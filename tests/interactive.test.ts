import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { respond } from './fixtures/native-loopback-response.js';
import { run } from '../src/interactive/index.js';
import { Sessions } from '../src/interactive/session.js';
import type { Actions, View } from '../src/interactive/types.js';

it('drives native turns through the interactive entry, queues and recalls prompts, and keeps private shell output local', async () => {
  const root = await mkdtemp(join(tmpdir(), 'interactive-turn-'));
  const workspace = join(root, 'work');
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    requests.push(Buffer.concat(chunks).toString());
    respond(
      res,
      requests.length,
      requests.length === 1 ? { command: 'echo native-round' } : `answer-${requests.length}`,
    );
  });
  let session: Sessions | undefined;
  let task: Promise<void> | undefined;
  let actions!: Actions, view!: View;
  const stop = vi.fn();
  const wait = async (text: string) =>
    vi.waitFor(
      () => {
        expect(view.rows.map((r) => r.text).join('\n')).toContain(text);
        expect(view.busy).toBe(false);
      },
      { timeout: 5000 },
    );
  try {
    vi.stubEnv('PI_FREEHAND_HOME', join(root, 'home'));
    await mkdir(workspace);
    await writeFile(join(workspace, 'example.txt'), '');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    session = await Sessions.open([
      '--workspace',
      workspace,
      '--session',
      join(root, 'session'),
      '--model',
      'openai/gpt-6-sol',
      '--base-url',
      `http://127.0.0.1:${address.port}/v1`,
    ]);
    task = run(session, (a) => {
      actions = a;
      return {
        draw: (v) => {
          view = v;
        },
        pick: async () => undefined,
        stop,
      };
    });
    actions.send('/help');
    await wait('/theme');
    actions.send('/thinking low');
    await wait('Thinking: low');
    expect(actions.complete('@exa')).toEqual(['@example.txt']);
    actions.send('!!printf private-text');
    await wait('private-text');
    actions.send('first question');
    actions.send('take back');
    expect(view.queued).toBe(1);
    expect(actions.recall()).toBe('take back');
    actions.send('second question');
    await wait('answer-3');
    expect(view.rows.some((r) => r.kind === 'tool')).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests.join('')).not.toMatch(/take back|private-text/);
    expect(requests[2]).toContain('second question');
    actions.send('/fork');
    await wait('Forked at entry');
    expect(view.rows.map((r) => r.text)).toContain('answer-3');
    actions.send('/new');
    await wait('Workspace:');
    expect(view.rows.map((r) => r.text)).not.toContain('answer-3');
    actions.send('/quit');
    await task;
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllEnvs();
    actions?.quit();
    actions?.quit();
    await task;
    await session?.close();
    server.close();
    server.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
