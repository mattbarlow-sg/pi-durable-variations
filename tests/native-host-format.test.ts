import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runNativeCli as cli } from '../src/cli.js';

let directory: string;
const session = () => join(directory, 'session');
const init = () =>
  cli([
    'init',
    '--session',
    session(),
    '--workspace',
    directory,
    '--model',
    'openai/gpt-6-sol',
    '--base-url',
    'http://127.0.0.1:9/v1',
  ]);
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'native-format-test-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it('does not initialize, read, fall back to, or overwrite an existing non-native session', async () => {
  await mkdir(session());
  await writeFile(join(session(), 'session.sqlite'), 'existing archive');
  await expect(init()).rejects.toThrow(/empty/);
  await expect(cli(['inspect', '--session', session()])).rejects.toThrow();
  expect(await readdir(session())).toEqual(['session.sqlite']);
  expect(await readFile(join(session(), 'session.sqlite'), 'utf8')).toBe('existing archive');
});
it('inspection of an idle native session is read-only and never requires provider availability', async () => {
  const { conversationId } = (await init()) as { conversationId: number };
  const before = await readFile(join(session(), 'native.sqlite'));
  expect(
    await cli(['transcript', '--session', session(), '--conversation', String(conversationId)]),
  ).toMatchObject({ entries: [] });
  expect(await cli(['inspect', '--session', session()])).toMatchObject({
    conversations: [{ id: conversationId }],
  });
  expect(await readFile(join(session(), 'native.sqlite'))).toEqual(before);
  await expect(
    cli(['input', '--session', session(), '--conversation', String(conversationId), '--prompt', 'x']),
  ).rejects.toThrow(/request-id/);
  await expect(cli(['transcript', '--session', session(), '--conversation', '999'])).rejects.toThrow(
    /conversation/i,
  );
});
it('refuses non-loopback transports before creating a database', async () => {
  await expect(
    cli([
      'init',
      '--session',
      session(),
      '--workspace',
      directory,
      '--model',
      'openai/gpt-6-sol',
      '--base-url',
      'https://example.org/v1',
    ]),
  ).rejects.toThrow(/local adapter/);
  expect(await readdir(session())).toEqual([]);
});
it('initializes with the normal provider catalog offline; an explicit loopback session never switches transports', async () => {
  const { conversationId } = await cli(['init', '--session', session(), '--workspace', directory,
    '--model', 'anthropic/claude-opus-4-7', '--thinking', 'low', '--max-turns', '3']) as { conversationId: number };
  const manifest = JSON.parse(await readFile(join(session(), 'native-host.json'), 'utf8'));
  expect(manifest).toMatchObject({ model: 'anthropic/claude-opus-4-7', thinking: 'low', maxTurns: 3 });
  expect(manifest.baseUrl).toBeUndefined();
  expect(await cli(['configure', '--session', session(), '--conversation', String(conversationId), '--model', 'openai/gpt-6-sol'])).toMatchObject({ configured: true });
  await rm(session(), { recursive: true });
  await init();
  await expect(cli(['configure', '--session', session(), '--conversation', String(conversationId), '--model', 'anthropic/claude-opus-4-7'])).rejects.toThrow(/Unknown model/);
});
