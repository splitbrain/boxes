import assert from 'node:assert/strict';
import { test } from 'vitest';
import { Activity, type Delay } from './activity.ts';

/** Silence in milliseconds after which the agent counts as stopped. */
const QUIET = 3_000;
/** Silence in milliseconds after which a turn counts as settled. */
const SETTLE = 30_000;

/**
 * A clock the test moves, and the timers armed against it.
 *
 * @returns The delay to give an Activity, and the function that moves the clock and fires the due timers.
 */
function clock(): { delay: Delay; pass: (ms: number) => void } {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const delay: Delay = (ms, fn) => {
    const id = next++;
    timers.set(id, { at: now + ms, fn });
    return () => timers.delete(id);
  };
  return {
    delay,
    // A timer armed while this call fires the due ones waits for the next call.
    pass: (ms) => {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
  };
}

/**
 * An Activity that records every transition and every settled turn.
 *
 * @returns The Activity, the function that moves its clock, its transitions and its settled threads.
 */
function activity(): {
  a: Activity;
  pass: (ms: number) => void;
  changes: Array<[string, boolean]>;
  settled: string[];
} {
  const { delay, pass } = clock();
  const changes: Array<[string, boolean]> = [];
  const settled: string[] = [];
  const a = new Activity({
    quietMs: QUIET,
    settleMs: SETTLE,
    onChange: (thread, speaking) => changes.push([thread, speaking]),
    onSettled: (thread) => settled.push(thread),
    delay,
  });
  return { a, pass, changes, settled };
}

/**
 * One update, as the adapter sends it.
 *
 * @param sessionUpdate The update kind.
 * @param over More fields of the update.
 * @returns The update.
 */
function update(sessionUpdate: string, over: Record<string, unknown> = {}): unknown {
  return { sessionUpdate, ...over };
}

/**
 * A tool call the agent is waiting on.
 *
 * @param toolCallId The id of the call.
 * @param over Fields that replace or add to the defaults.
 * @returns The `tool_call` update.
 */
function toolCall(toolCallId: string, over: Record<string, unknown> = {}): unknown {
  return update('tool_call', {
    toolCallId,
    status: 'pending',
    _meta: { claudeCode: { toolName: 'Bash' } },
    ...over,
  });
}

test('the agent is talking while it says things, and stops when it stops', () => {
  const { a, pass, changes } = activity();
  a.observe(
    't1',
    update('agent_message_chunk', { content: { type: 'text', text: 'hi' } }),
    'claude',
  );
  assert.equal(a.speaking('t1'), true);
  assert.deepEqual(changes, [['t1', true]]);

  // Every chunk restarts the quiet timer.
  pass(QUIET - 1);
  a.observe(
    't1',
    update('agent_message_chunk', { content: { type: 'text', text: 'there' } }),
    'claude',
  );
  pass(QUIET - 1);
  assert.equal(a.speaking('t1'), true);

  pass(QUIET);
  assert.equal(a.speaking('t1'), false);
  assert.deepEqual(changes, [
    ['t1', true],
    ['t1', false],
  ]);
});

test('a tool call the agent is waiting on is not silence', () => {
  const { a, pass } = activity();
  a.observe('t1', toolCall('call_1'), 'claude');
  // Two minutes of a silent test run.
  for (let i = 0; i < 40; i++) pass(QUIET);
  assert.equal(a.speaking('t1'), true);

  a.observe(
    't1',
    update('tool_call_update', { toolCallId: 'call_1', status: 'completed' }),
    'claude',
  );
  pass(QUIET);
  assert.equal(a.speaking('t1'), false);
});

test('a call that runs in the background is not the agent working', () => {
  const { a, pass } = activity();
  // Making the call counts as work. Waiting for it does not.
  a.observe(
    't1',
    toolCall('call_1', { rawInput: { command: 'npm run build', run_in_background: true } }),
    'claude',
  );
  assert.equal(a.speaking('t1'), true);
  pass(QUIET);
  assert.equal(a.speaking('t1'), false);

  a.observe('t1', toolCall('call_2', { _meta: { claudeCode: { toolName: 'Monitor' } } }), 'claude');
  pass(QUIET);
  assert.equal(a.speaking('t1'), false);
});

test("the adapter's own marker is what says a Codex call was backgrounded", () => {
  // Codex sends no `run_in_background` flag and no tool name, so the marker is
  // its only sign of a backgrounded call.
  const { a, pass } = activity();
  a.observe(
    't1',
    update('tool_call', {
      toolCallId: 'call_1',
      status: 'in_progress',
      kind: 'execute',
      content: [{ type: 'terminal', terminalId: 'term_1' }],
      _meta: { jetbrains: { air: { asyncTasks: { backgrounded: true } } } },
    }),
    'codex',
  );
  assert.equal(a.speaking('t1'), true);
  pass(QUIET);
  assert.equal(a.speaking('t1'), false);

  // The agent waits on a Codex call without the marker.
  a.observe(
    't1',
    update('tool_call', { toolCallId: 'call_2', status: 'in_progress', kind: 'execute' }),
    'codex',
  );
  for (let i = 0; i < 10; i++) pass(QUIET);
  assert.equal(a.speaking('t1'), true);
});

test('a turn is settled once, a while after it has actually stopped', () => {
  const { a, pass, settled } = activity();
  a.observe('t1', update('agent_message_chunk'), 'claude');
  pass(QUIET);
  // Quiet, but not yet settled.
  assert.deepEqual(settled, []);
  pass(SETTLE - QUIET);
  assert.deepEqual(settled, ['t1']);

  // And not again for the same silence.
  pass(SETTLE);
  assert.deepEqual(settled, ['t1']);
});

test('a thread that starts talking again is not announced as finished', () => {
  const { a, pass, settled } = activity();
  a.observe('t1', update('agent_message_chunk'), 'claude');
  pass(QUIET);
  // A pause between two tool calls, or a task report that wakes the agent, does not end the turn.
  a.observe('t1', update('agent_message_chunk'), 'claude');
  pass(SETTLE);
  assert.deepEqual(settled, []);
});

test('a prompt forwarded is the agent working, before it has said anything', () => {
  const { a, changes } = activity();
  a.begin('t1', 'codex');
  assert.equal(a.speaking('t1'), true);
  assert.deepEqual(changes, [['t1', true]]);
});

test('an update that is not the agent talking is not read as one', () => {
  const { a } = activity();
  a.observe('t1', update('current_mode_update', { currentModeId: 'plan' }), 'claude');
  a.observe('t1', update('available_commands_update', { availableCommands: [] }), 'claude');
  assert.equal(a.speaking('t1'), false);
});

test('threads are answered for separately', () => {
  const { a, pass, changes } = activity();
  a.observe('t1', update('agent_message_chunk'), 'claude');
  pass(QUIET - 1);
  a.observe('t2', update('agent_message_chunk'), 'claude');
  pass(1);

  assert.equal(a.speaking('t1'), false);
  assert.equal(a.speaking('t2'), true);
  assert.deepEqual(a.speakingThreads, ['t2']);
  assert.deepEqual(changes, [
    ['t1', true],
    ['t2', true],
    ['t1', false],
  ]);
});

test('a cancelled thread stops talking and announces nothing afterwards', () => {
  const { a, pass, changes, settled } = activity();
  a.observe('t1', toolCall('call_1'), 'claude');
  a.reset('t1');
  assert.equal(a.speaking('t1'), false);
  pass(SETTLE * 2);
  // The caller of reset() publishes the new state, so no change fires.
  assert.deepEqual(changes, [['t1', true]]);
  assert.deepEqual(settled, []);
});

test('an adapter that has gone takes every thread with it', () => {
  const { a, pass, settled } = activity();
  a.observe('t1', update('agent_message_chunk'), 'claude');
  a.observe('t2', update('agent_message_chunk'), 'claude');
  a.clear();
  assert.deepEqual(a.speakingThreads, []);
  pass(SETTLE * 2);
  assert.deepEqual(settled, []);
});

/**
 * The usage_update with a cost, which the Claude adapter sends when a
 * processing cycle is over.
 *
 * @param over Fields that replace or add to the defaults.
 * @returns The `usage_update` update.
 */
function cycleEnd(over: Record<string, unknown> = {}): unknown {
  return update('usage_update', {
    used: 41_000,
    size: 200_000,
    cost: { amount: 0.42, currency: 'USD' },
    ...over,
  });
}

test('the adapter saying the cycle is over is taken at its word', () => {
  const { a, changes, settled, pass } = activity();
  a.observe('t1', update('agent_message_chunk'), 'claude');
  // The usage_update with a cost ends the cycle before a timer runs out.
  a.observe('t1', cycleEnd(), 'claude');
  assert.equal(a.speaking('t1'), false);
  assert.deepEqual(changes, [
    ['t1', true],
    ['t1', false],
  ]);

  // The notification still waits out the whole settle window.
  assert.deepEqual(settled, []);
  pass(SETTLE);
  assert.deepEqual(settled, ['t1']);
});

test('a running total is not the end of anything', () => {
  const { a } = activity();
  a.observe('t1', update('agent_message_chunk'), 'claude');
  // The usage_update sent while a message streams carries no cost.
  a.observe('t1', update('usage_update', { used: 12_000, size: 200_000 }), 'claude');
  assert.equal(a.speaking('t1'), true);
});

test('a cycle that ends with a call still open ends anyway', () => {
  const { a } = activity();
  a.observe('t1', toolCall('call_1'), 'claude');
  // In a cancelled turn the call never completes.
  a.observe('t1', cycleEnd(), 'claude');
  assert.equal(a.speaking('t1'), false);
});

test('an update without a status does not open a finished call again', () => {
  const { a, pass } = activity();
  a.observe('t1', toolCall('call_1'), 'claude');
  a.observe(
    't1',
    update('tool_call_update', { toolCallId: 'call_1', status: 'completed' }),
    'claude',
  );
  a.observe('t1', cycleEnd(), 'claude');

  // The terminal of a background command exits long after its call completed.
  a.observe(
    't1',
    update('tool_call_update', {
      toolCallId: 'call_1',
      _meta: { terminal_exit: { terminal_id: 'call_1', exit_code: null, signal: null } },
    }),
    'claude',
  );
  assert.equal(a.speaking('t1'), true);
  pass(QUIET);
  assert.equal(a.speaking('t1'), false);
});

test('an update without a status leaves an open call open', () => {
  const { a, pass } = activity();
  a.observe('t1', toolCall('call_1'), 'claude');
  a.observe(
    't1',
    update('tool_call_update', { toolCallId: 'call_1', title: 'npm test' }),
    'claude',
  );
  for (let i = 0; i < 40; i++) pass(QUIET);
  assert.equal(a.speaking('t1'), true);
});

test('the end of the prompt ends a turn that left a call open', () => {
  const { a, pass, changes, settled } = activity();
  a.begin('t1', 'claude');
  // The call of a failed sub agent gets no final status.
  a.observe('t1', toolCall('call_1'), 'claude');
  a.end('t1');
  assert.equal(a.speaking('t1'), false);
  for (let i = 0; i < 40; i++) pass(QUIET);
  assert.deepEqual(changes, [
    ['t1', true],
    ['t1', false],
  ]);
  assert.deepEqual(settled, ['t1']);
});

test('the harness waking the agent starts it talking again, and ends again', () => {
  const { a, pass, changes, settled } = activity();
  a.observe('t1', update('agent_message_chunk'), 'claude');
  a.observe('t1', cycleEnd(), 'claude');
  pass(SETTLE);
  assert.deepEqual(settled, ['t1']);

  // A task reports in. No prompt is open, and the agent works and stops.
  a.observe('t1', update('user_message_chunk'), 'claude');
  assert.equal(a.speaking('t1'), true);
  a.observe('t1', cycleEnd({ _meta: { '_claude/origin': 'task-notification' } }), 'claude');
  assert.equal(a.speaking('t1'), false);
  pass(SETTLE);
  assert.deepEqual(settled, ['t1', 't1']);
  assert.deepEqual(changes, [
    ['t1', true],
    ['t1', false],
    ['t1', true],
    ['t1', false],
  ]);
});

/**
 * The usage_update without a cost, which the Claude adapter sends when a model response starts.
 *
 * @param over Fields that replace or add to the defaults.
 * @returns The `usage_update` update.
 */
function cycleStart(over: Record<string, unknown> = {}): unknown {
  return update('usage_update', {
    used: 12_000,
    size: 200_000,
    _meta: { '_claude/model': 'claude-opus-5-6' },
    ...over,
  });
}

/** The usage_update that the Claude adapter sends after it loaded a thread. */
const CONTEXT_USAGE = cycleStart({ _meta: undefined });

/** The usage_update that the Claude adapter sends when the subscription limits change. */
const LIMITS = cycleStart({
  _meta: { '_claude/model': 'claude-opus-5-6', '_claude/rateLimit': { status: 'allowed' } },
});

test('the context usage of a loaded thread does not start the agent', () => {
  const { a, changes } = activity();
  a.observe('t1', CONTEXT_USAGE, 'claude');
  assert.equal(a.speaking('t1'), false);
  assert.deepEqual(changes, []);
});

test('a limit change after the end of a cycle leaves the agent stopped', () => {
  const { a, pass, changes, settled } = activity();
  a.begin('t1', 'claude');
  a.observe('t1', cycleEnd(), 'claude');
  a.observe('t1', LIMITS, 'claude');
  assert.equal(a.speaking('t1'), false);
  pass(SETTLE);
  assert.deepEqual(settled, ['t1']);
  assert.deepEqual(changes, [
    ['t1', true],
    ['t1', false],
  ]);
});

test('a limit change inside a cycle keeps the agent working', () => {
  const { a, pass } = activity();
  a.observe('t1', cycleStart(), 'claude');
  a.observe('t1', LIMITS, 'claude');
  for (let i = 0; i < 40; i++) pass(QUIET);
  assert.equal(a.speaking('t1'), true);
});

test('a prompt keeps the agent working while the model thinks without text', () => {
  const { a, pass, changes, settled } = activity();
  a.begin('t1', 'claude');
  a.observe('t1', cycleStart(), 'claude');
  // Some models send the summary of their thinking only when the thinking ends.
  for (let i = 0; i < 40; i++) pass(QUIET);
  assert.equal(a.speaking('t1'), true);
  assert.deepEqual(settled, []);

  a.observe('t1', update('agent_thought_chunk'), 'claude');
  a.observe('t1', cycleEnd(), 'claude');
  assert.equal(a.speaking('t1'), false);
  pass(SETTLE);
  assert.deepEqual(settled, ['t1']);
  assert.deepEqual(changes, [
    ['t1', true],
    ['t1', false],
  ]);
});

test('a cycle that a task report starts keeps the agent working until its end', () => {
  const { a, pass } = activity();
  // A task report starts the cycle without a prompt.
  a.observe('t1', cycleStart(), 'claude');
  assert.equal(a.speaking('t1'), true);
  for (let i = 0; i < 40; i++) pass(QUIET);
  assert.equal(a.speaking('t1'), true);

  a.observe('t1', cycleEnd(), 'claude');
  assert.equal(a.speaking('t1'), false);
});

test('output after the end of a cycle stops with the quiet timer', () => {
  const { a, pass } = activity();
  a.begin('t1', 'claude');
  a.observe('t1', cycleEnd(), 'claude');
  // A background sub agent talks after the main agent is done.
  a.observe('t1', update('agent_message_chunk'), 'claude');
  assert.equal(a.speaking('t1'), true);
  pass(QUIET);
  assert.equal(a.speaking('t1'), false);
});

test('a cancel ends the cycle', () => {
  const { a, pass } = activity();
  a.begin('t1', 'claude');
  a.reset('t1');
  a.observe('t1', update('agent_message_chunk'), 'claude');
  pass(QUIET);
  assert.equal(a.speaking('t1'), false);
});

test('a harness that does not report its cycles stops with the quiet timer', () => {
  const { a, pass } = activity();
  a.begin('t1', 'codex');
  a.observe('t1', cycleStart(), 'codex');
  pass(QUIET);
  assert.equal(a.speaking('t1'), false);
});
