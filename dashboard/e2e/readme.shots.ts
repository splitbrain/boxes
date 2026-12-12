/**
 * Makes the README screenshots from demo data.
 *
 * The orchestrator runs in process, with the fake Docker daemon and the stub agent of the e2e tests. Run the file with
 * npm run screenshots in the dashboard directory.
 */

import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ThreadUpdate } from '../src/stores/thread/acp-types.ts';
import { closeBrowser, openPage } from './browser.ts';
import { DEFAULT_BOX, startOrchestrator, type TestOrchestrator } from './orchestrator.ts';
import type { PermissionScript } from './stub-gateway.ts';

/** The directory of the README screenshots. */
const SHOT_DIR = resolve(import.meta.dirname, '../../doc/screenshots');

/** The box that most screenshots show. */
const BOX = DEFAULT_BOX.id;

/** The name of the box that most screenshots show. */
const BOX_NAME = 'payment service';

/** One minute in milliseconds. */
const MINUTE = 60_000;

/** The orchestrator for all screenshots except the thread. */
let stub: TestOrchestrator;

/**
 * Saves the visible part of a page as a README screenshot.
 *
 * @param page The page to capture.
 * @param name The file name without the extension.
 */
async function save(page: Page, name: string): Promise<void> {
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: resolve(SHOT_DIR, `${name}.png`), animations: 'disabled' });
}

/**
 * Builds one message part of a thread history.
 *
 * @param role The sender of the message.
 * @param id The message id. Parts with the same id make one message.
 * @param text The Markdown text.
 * @returns The update.
 */
function message(role: 'user' | 'agent', id: string, text: string): ThreadUpdate {
  return {
    sessionUpdate: role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
    messageId: id,
    content: { type: 'text', text },
  } as ThreadUpdate;
}

/**
 * Builds one finished tool call of a thread history.
 *
 * @param id The tool call id.
 * @param kind The ACP tool kind, for example read or edit.
 * @param title The title the agent gave the call.
 * @returns The update.
 */
function toolCall(id: string, kind: string, title: string): ThreadUpdate {
  return {
    sessionUpdate: 'tool_call',
    toolCallId: id,
    kind,
    title,
    status: 'completed',
  } as ThreadUpdate;
}

/** The conversation that the thread screenshot shows. */
const HISTORY: ThreadUpdate[] = [
  message(
    'user',
    'u1',
    'The payment provider sometimes answers a webhook with a 503. We lose these events. Add a retry.',
  ),
  toolCall('t1', 'read', 'Read src/webhooks/handler.ts'),
  toolCall('t2', 'search', 'Search for "deliverWebhook"'),
  toolCall('t3', 'read', 'Read src/db/schema.ts'),
  message(
    'agent',
    'a1',
    'The handler drops an event when the delivery fails. I added a retry queue:\n\n' +
      '- **3 attempts** with exponential backoff (1 s, 4 s, 16 s)\n' +
      '- a `webhook_attempts` table that records each attempt\n' +
      '- a log entry for each event that still fails\n',
  ),
  toolCall('t4', 'edit', 'Edit src/webhooks/handler.ts'),
  toolCall('t5', 'edit', 'Write src/webhooks/retry.ts'),
  toolCall('t6', 'edit', 'Write migrations/0007_webhook_attempts.sql'),
  toolCall('t7', 'execute', 'npm test'),
  message(
    'agent',
    'a2',
    'All 52 tests pass. The new table needs a migration of the development database.',
  ),
];

/** The permission request at the end of the thread. */
const MIGRATION_REQUEST: PermissionScript = {
  match: () => true,
  toolCall: {
    toolCallId: 'p1',
    title: 'npm run db:migrate',
    kind: 'execute',
    rawInput: { command: 'npm run db:migrate' },
  },
  options: [
    { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
  ],
  after: () => [],
};

/** The webhook handler at HEAD. */
const HANDLER_BEFORE = `import type { WebhookEvent } from './types';
import { deliverWebhook } from './deliver';
import { log } from '../log';

/** Sends one event to the endpoint of the merchant. */
export async function handleWebhook(event: WebhookEvent): Promise<void> {
  const res = await deliverWebhook(event);
  if (!res.ok) {
    log.warn('webhook delivery failed', { id: event.id, status: res.status });
  }
}
`;

/** The webhook handler in the working tree, after the agent changed it. */
const HANDLER_AFTER = `import type { WebhookEvent } from './types';
import { deliverWebhook } from './deliver';
import { scheduleRetry } from './retry';
import { log } from '../log';

/** Sends one event to the endpoint of the merchant, and retries a failed delivery. */
export async function handleWebhook(event: WebhookEvent, attempt = 1): Promise<void> {
  const res = await deliverWebhook(event);
  if (res.ok) return;

  if (res.status >= 500 && attempt < 3) {
    await scheduleRetry(event, attempt + 1, 4 ** (attempt - 1) * 1000);
    return;
  }
  log.warn('webhook delivery failed', { id: event.id, status: res.status, attempt });
}
`;

/** The new retry module, which Git does not track. */
const RETRY = `import type { WebhookEvent } from './types';
import { db } from '../db';

/** Stores a delivery attempt and runs it after a delay. */
export async function scheduleRetry(event: WebhookEvent, attempt: number, delayMs: number) {
  await db.insertInto('webhook_attempts').values({ eventId: event.id, attempt }).execute();
  setTimeout(() => void import('./handler').then((m) => m.handleWebhook(event, attempt)), delayMs);
}
`;

/** The files of the workspace that the review screenshot shows. */
const FILES: Record<string, string> = {
  'payment-service/README.md': '# payment service\n\nTakes payments and sends webhooks.\n',
  'payment-service/package.json': '{\n  "name": "payment-service",\n  "private": true\n}\n',
  'payment-service/src/webhooks/handler.ts': HANDLER_AFTER,
  'payment-service/src/webhooks/retry.ts': RETRY,
  'payment-service/src/webhooks/deliver.ts': "export { deliverWebhook } from '../http/deliver';\n",
  'payment-service/migrations/0007_webhook_attempts.sql':
    'CREATE TABLE webhook_attempts (\n  event_id TEXT NOT NULL,\n  attempt INTEGER NOT NULL\n);\n',
  'shared-config/biome.json': '{\n  "formatter": { "lineWidth": 100 }\n}\n',
};

/**
 * Sends one request to the API of the orchestrator.
 *
 * @param method The HTTP method.
 * @param path The path of the API endpoint.
 * @param body The JSON body, if any.
 * @returns The decoded JSON answer.
 * @throws Error When the orchestrator answers with an error status.
 */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${stub.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}`);
  return (await res.json()) as T;
}

test('thread', async () => {
  // A separate orchestrator makes the thread of the screenshot the default thread of the stub agent. The test runs
  // before the shared orchestrator starts, because the close of an orchestrator removes the fake Docker daemon.
  const own = await startOrchestrator(
    [{ name: BOX_NAME, threads: [{ title: 'Retry failed webhooks' }] }],
    {
      queuedPermission: MIGRATION_REQUEST,
    },
  );
  try {
    for (const update of HISTORY) own.gateway.emit(update);
    const { page, close } = await openPage(
      own.url,
      `/boxes/${BOX}/threads/${DEFAULT_BOX.threadId}`,
      'dark',
    );
    try {
      const approval = page.locator('[data-slot="tool-fallback-approval"]');
      await expect.poll(() => approval.isVisible()).toBe(true);
      await expect.poll(() => page.getByText('All 52 tests pass').isVisible()).toBe(true);
      await save(page, 'thread');
    } finally {
      await close();
    }
  } finally {
    await own.close();
  }
});

describe('with the shared orchestrator', () => {
  beforeAll(async () => {
    const now = Date.now();
    stub = await startOrchestrator([
      {
        name: BOX_NAME,
        threads: [
          { title: 'Retry failed webhooks', pendingCount: 1, lastActiveAt: now - 20_000 },
          {
            title: 'Review the refund flow',
            harness: 'codex',
            turnActive: true,
            speaking: true,
            lastActiveAt: now - 4 * MINUTE,
          },
          {
            title: 'Update the API docs',
            harness: 'opencode',
            done: true,
            lastActiveAt: now - 3 * 60 * MINUTE,
          },
        ],
        attachedCount: 1,
        diskBytes: 1.8 * 1024 ** 3,
      },
      {
        id: '99887766',
        name: 'data pipeline',
        threads: [
          {
            title: 'Speed up the nightly import',
            turnActive: true,
            backgroundBusy: true,
            lastActiveAt: now - 40_000,
          },
        ],
        diskBytes: 3.1 * 1024 ** 3,
      },
      {
        id: 'e5f6a7b8',
        name: 'dotfiles',
        status: 'stopped',
        containerRunning: false,
        threads: [{ title: 'Add a tmux config', lastActiveAt: now - 3 * 24 * 60 * MINUTE }],
        diskBytes: 220 * 1024 ** 2,
      },
    ]);
  });

  afterAll(async () => {
    await stub.close();
  });

  test('box list', async () => {
    const { page, close } = await openPage(stub.url, '/', 'light');
    try {
      await expect.poll(() => page.getByText('Retry failed webhooks').isVisible()).toBe(true);
      await expect.poll(() => page.getByText('1 approval').isVisible()).toBe(true);
      await save(page, 'box-list');
    } finally {
      await close();
    }
  });

  test('review', async () => {
    stub.review(BOX, {
      files: FILES,
      committed: {
        'payment-service/README.md': FILES['payment-service/README.md'] ?? '',
        'payment-service/package.json': FILES['payment-service/package.json'] ?? '',
        'payment-service/src/webhooks/handler.ts': HANDLER_BEFORE,
        'payment-service/src/webhooks/deliver.ts':
          FILES['payment-service/src/webhooks/deliver.ts'] ?? '',
        'shared-config/biome.json': FILES['shared-config/biome.json'] ?? '',
      },
      repos: ['payment-service', 'shared-config'],
    });
    const path = 'payment-service/src/webhooks/handler.ts';
    await stub.comment(
      BOX,
      path,
      11,
      'Only retry on 502, 503 and 504. A 500 is a bug on their side.',
    );

    const { page, close } = await openPage(
      stub.url,
      `/boxes/${BOX}/review?path=${encodeURIComponent(path)}`,
      'light',
      'desktop',
    );
    try {
      await expect.poll(() => page.getByText('Only retry on 502').isVisible()).toBe(true);
      for (const folder of ['payment-service', 'src', 'webhooks']) {
        const button = page.getByRole('button', { name: new RegExp(`^${folder}( |$)`) });
        if ((await button.getAttribute('aria-expanded')) === 'false') await button.click();
      }
      await expect
        .poll(() => page.getByRole('button', { name: /retry\.ts/ }).isVisible())
        .toBe(true);
      // The file is short. A lower viewport leaves out the empty part of the pane.
      await page.setViewportSize({ width: 1280, height: 560 });
      await save(page, 'review');
    } finally {
      await close();
    }
  });

  test('terminal', async () => {
    // The helpers add the ANSI colors that git and Vitest print in a terminal.
    const red = (text: string) => `\x1b[31m${text}\x1b[39m`;
    const green = (text: string) => `\x1b[32m${text}\x1b[39m`;
    const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
    const bold = (text: string) => `\x1b[1m${text}\x1b[22m`;
    const testFile = (dir: string, file: string, tests: number, ms: number) =>
      ` ${green('✓')} ${dim(dir)}${file} ${dim(`(${tests} tests)`)} ${green(`${ms}ms`)}`;
    const answers: Record<string, string> = {
      'git status --short': [
        ` ${red('M')} src/webhooks/handler.ts`,
        `${red('??')} migrations/0007_webhook_attempts.sql`,
        `${red('??')} src/webhooks/retry.ts`,
      ].join('\r\n'),
      'npm test': [
        '> payment-service@1.4.0 test',
        '> vitest run',
        '',
        ` ${bold('\x1b[46m\x1b[30m RUN \x1b[39m\x1b[49m')} \x1b[36mv4.0.8 \x1b[39m${dim('/workspace/payment-service')}`,
        '',
        testFile('src/webhooks/', 'retry.test.ts', 6, 41),
        testFile('src/webhooks/', 'handler.test.ts', 9, 63),
        testFile('src/payments/', 'refund.test.ts', 37, 212),
        '',
        ` ${dim('Test Files')}  ${bold(green('3 passed'))} \x1b[90m(3)\x1b[39m`,
        `      ${dim('Tests')}  ${bold(green('52 passed'))} \x1b[90m(52)\x1b[39m`,
        `   ${dim('Duration')}  1.84s`,
      ].join('\r\n'),
    };
    stub.terminalAnswer = (line) => answers[line] ?? '';

    const { page, close } = await openPage(stub.url, `/boxes/${BOX}/terminal`, 'light');
    try {
      const screen = page.locator('.xterm-screen');
      await expect.poll(() => screen.innerText()).toContain('agent@box');
      await page.locator('.xterm-helper-textarea').focus();
      for (const line of Object.keys(answers)) {
        await page.keyboard.type(line);
        await page.keyboard.press('Enter');
      }
      await expect.poll(() => screen.innerText()).toContain('52 passed');
      await save(page, 'terminal');
    } finally {
      await close();
    }
  });

  test('agent set', async () => {
    await stub.agentSets(
      {
        agentsMd: 'Write commit messages in the conventional commit style.\n',
        items: [
          { name: 'commit', content: '---\nname: commit\n---\nCommit the staged changes.\n' },
        ],
      },
      [
        {
          id: 'ts',
          name: 'TypeScript projects',
          agentsMd:
            'Use strict TypeScript. Do not use `any`.\n\nRun `npm run check` and `npm test` before you finish a task.\n',
          items: [
            {
              name: 'vitest',
              content: '---\nname: vitest\ndescription: Write and run Vitest tests\n---\n',
            },
          ],
          repos: [
            { url: 'https://github.com/example/typescript-skills', skills: ['biome', 'tsconfig'] },
          ],
          mcpServers: [
            { name: 'docs', url: 'https://docs.example.org/mcp', auth: 'none', headers: [] },
          ],
        },
      ],
    );

    const { page, close } = await openPage(stub.url, '/agents/ts', 'light');
    try {
      await expect.poll(() => page.getByText('AGENTS.md').first().isVisible()).toBe(true);
      await save(page, 'agent-set');
    } finally {
      await close();
    }
  });

  test('egress profile', async () => {
    const profile = await call<{ id: string }>('POST', '/api/egress-profiles', {
      name: 'Node.js development',
      hosts: ['registry.npmjs.org', 'github.com', '*.githubusercontent.com', 'api.stripe.com'],
    });

    const { page, close } = await openPage(stub.url, `/egress/${profile.id}`, 'light');
    try {
      await expect
        .poll(() => page.getByRole('textbox', { name: 'Hosts' }).inputValue())
        .toContain('api.stripe.com');
      await save(page, 'egress-profile');
    } finally {
      await close();
    }
  });

  test('credentials', async () => {
    const { page, close } = await openPage(stub.url, '/settings', 'light');
    try {
      await expect.poll(() => page.getByRole('heading', { name: 'GitHub' }).isVisible()).toBe(true);
      await save(page, 'credentials');
    } finally {
      await close();
    }
  });
});

afterAll(async () => {
  await closeBrowser();
});
