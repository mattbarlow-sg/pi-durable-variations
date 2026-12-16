import { createServer } from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { NativeHost, ROOT_CONVERSATION_ID as root, branchUsage, type NativeHostConfig } from '../src/index.js';
import { respond } from './fixtures/native-loopback-response.js';

it('shares validated session metadata and independent branch settings and usage through the public API', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'pi-consumer-')));
  const dir = join(workspace, 'session');
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    respond(res, ++calls, `reply ${calls}`);
  });
  let host: NativeHost | undefined;
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const create: NativeHostConfig = {
      workspace,
      model: 'openai/gpt-6-sol',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
    };
    expect(NativeHost.exists(dir)).toBe(false);
    host = await NativeHost.open(dir, { create });
    expect(host.directory).toBe(dir);
    expect(Object.isFrozen(host.config)).toBe(true);
    expect(host.listModels()).toContain(create.model);
    await host.checkAccess(root);
    expect(calls).toBe(0);
    expect(await host.usage(root)).toBeUndefined();
    await host.configure(root, { model: create.model, thinkingLevel: 'low' });
    expect(await host.input(root, 'first', 'hello')).toMatchObject({ status: 'done' });
    const { entries } = await host.transcript(root);
    const usage = await host.usage(root);
    expect(usage?.totalTokens).toBe(15);
    expect(usage).toEqual(branchUsage(entries, root));
    const { conversationId: child } = await host.fork(root, entries.at(-1)!.id);
    expect(await host.usage(child)).toBeUndefined();
    await host.setThinking(child, 'medium');
    await host.close();
    expect(NativeHost.exists(dir)).toBe(true);
    await expect(NativeHost.open(dir, { expectedWorkspace: dir })).rejects.toThrow('different workspace');
    host = await NativeHost.open(dir, { expectedWorkspace: workspace });
    expect(host.config).toEqual(create);
    expect(await host.settings(root)).toEqual({ model: create.model, thinkingLevel: 'low' });
    expect((await host.settings(child)).thinkingLevel).toBe('medium');
    expect(await host.input(child, 'child', 'continue')).toMatchObject({ status: 'done' });
    expect((await host.usage(child))?.totalTokens).toBe(15);
    expect(await host.usage(root)).toEqual(usage);
    expect(calls).toBe(2);
  } finally {
    await host?.close();
    server.close();
    server.closeAllConnections();
    await rm(workspace, { recursive: true, force: true });
  }
});
