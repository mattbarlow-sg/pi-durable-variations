import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Sessions } from '../src/interactive/session.js';
import { respond } from './fixtures/native-loopback-response.js';

it('navigates native branches, rewinds without deleting history, and restores a named session after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'interactive-session-'));
  vi.stubEnv('PI_FREEHAND_HOME', root);
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain body */
    }
    respond(res, ++calls, `reply ${calls}`);
  });
  let s: Sessions | undefined;
  const cancel = async () => undefined;
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected port');
    const flags = ['--workspace', root, '--base-url', `http://127.0.0.1:${address.port}/v1`];
    s = await Sessions.open(flags);
    const original = s.dir,
      id = s.id;
    expect(s.model).toBe('openai/gpt-6-sol');
    await s.command('/rename Primary', cancel);
    expect(await s.command('/model', async (_, items) => items.find((m) => m === s!.model))).toContain(s.model);
    await s.host.input(s.id, 'one', 'first question');
    await s.host.input(s.id, 'two', 'second question');
    expect(await s.command('/usage', cancel)).toContain('30 tokens');
    await s.command('/rewind', async (_, items) => items.at(-1));
    expect(s.id).not.toBe(id);
    const preview = await s.command('/context', cancel);
    expect(preview).toContain('first question');
    expect(preview).not.toContain('second question');
    await s.command('/new', cancel);
    expect(s.dir).not.toBe(original);
    await s.close();
    s = await Sessions.open(flags);
    const blocker = await Sessions.open(['--session', original]);
    const primary = async (_title: string, items: string[]) => items.find((item) => item.includes('Primary'));
    const current = s.dir;
    try {
      await expect(s.command('/resume', primary)).rejects.toThrow();
      expect(s.dir).toBe(current);
    } finally {
      await blocker.close();
    }
    await s.command('/resume', primary);
    expect(s.dir).toBe(original);
    expect(s.id).toBe(id);
    expect(await s.command('/context', cancel)).toContain('second question');
    expect(await s.command('/fork', cancel)).toContain('Forked');
    expect(s.id).not.toBe(id);
    expect(calls).toBe(2);
  } finally {
    await s?.close();
    server.close();
    server.closeAllConnections();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
