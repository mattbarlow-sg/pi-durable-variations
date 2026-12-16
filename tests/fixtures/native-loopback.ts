import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeHost, type NativeHostConfig } from '../../src/native-host.js';
import { respond } from './native-loopback-response.js';

export { respond };
/** Wait until `check` holds: for something another process or a running turn does. */
export async function until(check: () => boolean | Promise<boolean>, what = 'condition') {
  for (let n = 0; n < 400; n++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** One item of a Responses request body, as far as the tests read it. */
export type Item = {
  type?: string;
  role?: string;
  content?: string | { type: string; text?: string; image_url?: string }[];
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: unknown;
};
export type Body = { input: Item[]; instructions?: string; tools?: unknown[]; reasoning?: { effort?: string; summary?: string }; parallel_tool_calls?: boolean };
/** What the scripted service does with one request: a reply, a tool call, or an HTTP error. */
export type Step = string | { command: string; description?: string; timeout_s?: number } | { status: number; body: unknown } | ((res: ServerResponse) => void);

/** The text of every message item, with the role it was sent under. */
export const texts = (body: Body) =>
  body.input.flatMap((item) =>
    item.role === undefined || item.type === 'additional_tools'
      ? []
      : [
          {
            role: item.role,
            text:
              typeof item.content === 'string'
                ? item.content
                : (item.content ?? []).map((part) => part.text ?? `<${part.type}>`).join(''),
          },
        ],
  );
export const notes = (body: Body) =>
  texts(body)
    .filter((item) => item.text.startsWith('[harness] '))
    .map((item) => item.text);

/** A real host with real bash and SQLite, and a local service that answers each request from a script. */
export async function loopback(script: (n: number, body: Body) => Step, create: Partial<NativeHostConfig> = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'pi-freehand-')));
  const session = join(workspace, 'session');
  const requests: Body[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Body;
    requests.push(body);
    const step = script(requests.length, body);
    if (typeof step === 'function') return step(res);
    if (typeof step === 'object' && 'status' in step) {
      res.writeHead(step.status, { 'content-type': 'application/json' });
      return void res.end(typeof step.body === 'string' ? step.body : JSON.stringify(step.body));
    }
    respond(res, requests.length, typeof step === 'string' ? step : { description: 'Run a command', ...step });
  });
  const started = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await started;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const open = (creating = false) =>
    NativeHost.open(session, creating ? { create: { workspace, model: 'openai/gpt-6-sol', baseUrl, ...create } } : {});
  let host = await open(true);
  const root = (await host.inspect()).conversations[0]!.id;
  return {
    workspace,
    session,
    requests,
    root,
    get host() {
      return host;
    },
    file: (id: number = root) => join(session, 'sessions', String(id), 'transcript.json'),
    async reopen() {
      await host.close();
      host = await open();
      return host;
    },
    async close() {
      await host.close().catch(() => {});
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await rm(workspace, { recursive: true, force: true });
    },
  };
}
/** A bash command that runs `source` as a Node script, with the transcript's path in `process.env.T`. */
export const node = (source: string) =>
  `T="$FREEHAND_SESSION/transcript.json" node -e '${source.replaceAll("'", "'\\''")}'`;
/** A Node script that reads the transcript's items into `items`, runs `change`, and writes them back. */
export const edit = (change: string) =>
  node(
    `const fs=require("node:fs");const f=JSON.parse(fs.readFileSync(process.env.T,"utf8"));const items=f.items;${change};fs.writeFileSync(process.env.T,JSON.stringify(f))`,
  );
