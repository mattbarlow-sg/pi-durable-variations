import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, vi } from 'vitest';
import { NativeHost } from '../src/native-host.js';
import { follow, interrupt } from '../src/interactive/live.js';
import type { Row } from '../src/interactive/types.js';
import { respond } from './fixtures/native-loopback-response.js';
import { ROOT_CONVERSATION_ID as id } from '@earendil-works/pi-durable';

it.each(['provider', 'tool', 'after tools'])(
  'stops during %s and continues on the same native branch',
  async (phase) => {
    const workspace = await mkdtemp(join(tmpdir(), 'native-follow-'));
    let calls = 0,
      ready = false;
    const server = createServer(async (req, res) => {
      for await (const _ of req) {
        /* drain */
      }
      ++calls;
      if (ready) respond(res, calls, 'finished');
      else if (calls === 1 && phase !== 'provider')
        respond(res, calls, { command: phase === 'tool' ? 'echo ready; sleep 20' : 'echo failure; exit 2' });
    });
    let host: NativeHost | undefined, stop: (() => Promise<void>) | undefined;
    try {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('No address');
      host = await NativeHost.open(join(workspace, 'session'), {
        create: { workspace, model: 'openai/gpt-6-sol', baseUrl: `http://127.0.0.1:${address.port}/v1` },
      });
      let rows: Row[] = [],
        usage = '';
      stop = await follow(host, id, (r, u) => {
        rows = r;
        usage = u;
      });
      const pending = host.input(id, 'first', 'hello');
      await vi.waitFor(
        () => {
          expect(calls).toBe(phase === 'after tools' ? 2 : 1);
          if (phase === 'tool') expect(rows.find((r) => r.running)?.text).toContain('sleep 20');
          if (phase === 'after tools') expect(rows.find((r) => r.kind === 'tool')?.output).toContain('failure');
        },
        { timeout: 4000 },
      );
      await interrupt(host, id);
      expect(await pending).toMatchObject({ status: 'unanswered', reason: 'aborted' });
      expect(await host.resume(id, 'first')).toMatchObject({ status: 'unanswered', reason: 'aborted' });
      ready = true;
      expect(await host.input(id, 'next', 'try again')).toMatchObject({ status: 'done' });
      await vi.waitFor(() => {
        expect(usage).toContain('tokens');
        expect(rows.at(-1)?.text).toBe('finished');
      });
      expect(rows.filter((r) => r.kind === 'user').map((r) => r.text)).toEqual(['hello', 'try again']);
      expect(calls).toBe(phase === 'after tools' ? 3 : 2);
    } finally {
      await stop?.();
      server.close();
      server.closeAllConnections();
      await host?.close();
      await rm(workspace, { recursive: true, force: true });
    }
  },
  12000,
);
