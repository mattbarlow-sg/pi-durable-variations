import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { expect, it, vi } from 'vitest';
import { respond } from './fixtures/native-loopback-response.js';

const cli = resolve('dist/cli.js');
const run = promisify(execFile);

it('opts in only via the new verb, without consuming a pipeline or changing bare usage', async () => {
  const invoke = (...args) => run(process.execPath, [cli, ...args], { timeout: 10000 });
  await expect(invoke()).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: expect.stringContaining('Native JSON commands (each requires --session DIR)'),
  });
  await expect(invoke('interactive')).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: expect.stringContaining('requires a terminal'),
  });
  const top = await invoke('--help');
  expect(top.stderr).toBe('');
  const [terminal, native] = top.stdout.split('Native JSON commands (each requires --session DIR):');
  expect(terminal).toContain('interactive [--session DIR]');
  expect(terminal).toContain('pi-freehand interactive --help');
  expect(terminal).not.toContain('requires --session');
  expect(native).toContain('init --workspace');
  expect(native).toContain('resume --conversation');
  const detail = (await invoke('interactive', '--help')).stdout;
  expect(detail).toContain('/resume');
  expect(detail).toContain('--conversation ID');
  expect(terminal).toContain(detail.split('\n')[0].replace('pi-freehand ', ''));
}, 30000);

// util-linux script allocates a real PTY, so exercise the editor, not a mock readline pipe.
it.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/script'))(
  'sends a real turn through a PTY and restores the terminal on exit',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-terminal-'));
    const requests = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(Buffer.concat(chunks).toString());
      respond(res, requests.length, 'terminal-answer');
    });
    let child;
    try {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = `http://127.0.0.1:${server.address().port}/v1`;
      child = spawn(
        '/usr/bin/script',
        [
          '-qec',
          `stty rows 36 cols 100; exec "$NODE" "$CLI" interactive --session session --model openai/gpt-6-sol --base-url ${address}`,
          '/dev/null',
        ],
        {
          cwd: dir,
          env: {
            HOME: dir,
            PATH: process.env.PATH,
            TERM: 'xterm-256color',
            NODE: process.execPath,
            CLI: cli,
            NO_PROXY: '127.0.0.1',
          },
          timeout: 20000,
        },
      );
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk) => (output += chunk));
      const exited = new Promise((resolve) => child.once('exit', resolve));
      const seen = async (text) =>
        vi.waitFor(() => expect(stripVTControlCharacters(output).slice(-5000)).toContain(text), { timeout: 8000 });
      await seen('gpt-6-sol');
      child.stdin.write('/help\r');
      await seen('Ctrl-R history');
      child.stdin.write('terminal-question\r');
      await seen('terminal-answer');
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain('terminal-question');
      child.stdin.write('\x04\x04');
      await expect(exited).resolves.toBe(0);
    } finally {
      child?.kill();
      server.close();
      server.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    }
  },
  25000,
);
