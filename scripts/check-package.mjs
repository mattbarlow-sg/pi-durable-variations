/** Explicit integration check: npm may need network access to install dependencies.
 * All model requests go to this process; no credentials are passed to the consumer. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import { respond } from '../tests/fixtures/native-loopback-response.ts';

const exec = promisify(execFile);
const dir = await mkdtemp(join(tmpdir(), 'pi-package-'));
const bin = join(dir, 'node_modules/.bin/pi-freehand');
const env = { PATH: process.env.PATH, HOME: dir, TERM: 'xterm-256color', NO_PROXY: '127.0.0.1' };
const run = async (program, ...args) =>
  (await exec(program, args, { cwd: dir, env, timeout: 30000 })).stdout.trim();
const requests = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  requests.push(Buffer.concat(chunks).toString());
  respond(res, requests.length, `fixture-answer-${requests.length}`);
});

async function terminalTurn() {
  const command = 'stty rows 36 cols 100; exec "$BIN" interactive --session session';
  // macOS script requires a terminal on stdin. Python's pty can bridge Node's pipes to a real terminal.
  const pty = 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))';
  const [launcher, ...args] =
    process.platform === 'darwin'
      ? ['python3', '-c', pty, 'sh', '-c', command]
      : ['/usr/bin/script', '-qec', command, '/dev/null'];
  const child = spawn(launcher, args, { cwd: dir, env: { ...env, BIN: bin }, timeout: 20000 });
  await once(child, 'spawn');
  const closed = once(child, 'close');
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  async function seen(marker) {
    for (let n = 0; n < 160 && child.exitCode === null && child.signalCode === null; n++) {
      if (stripVTControlCharacters(output).includes(marker)) return;
      await delay(50);
    }
    throw new Error(`Missing ${marker} in terminal: ${stripVTControlCharacters(output).slice(-1200)}`);
  }
  try {
    await seen('fixture-answer-2'); // CLI and library history are visible in the terminal.
    child.stdin.write('terminal-question\r');
    await seen('fixture-answer-3');
    // Rendering the last answer can precede the idle event. Send separate
    // keystrokes so the terminal cannot coalesce both into a single input.
    child.stdin.write('\x04');
    await Promise.race([closed, delay(500)]);
    if (child.exitCode === null && child.signalCode === null) child.stdin.write('\x04');
    assert.equal((await closed)[0], 0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

try {
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  await exec('npm', ['pack', '--pack-destination', dir, '--silent']);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  await exec(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `./${pkg.name}-${pkg.version}.tgz`,
      `@types/node@${pkg.devDependencies['@types/node']}`,
    ],
    { cwd: dir },
  );
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const installed = await readFile(join(dir, 'node_modules', pkg.name, file), 'utf8');
    assert.equal(installed, await readFile(file, 'utf8'), `Installed ${file} differs from its source`);
  }
  await copyFile('scripts/consumer.mts', join(dir, 'consumer.mts'));
  await run(
    process.execPath,
    resolve('node_modules/typescript/bin/tsc'),
    '--strict',
    '--module',
    'nodenext',
    '--target',
    'es2024',
    '--types',
    'node',
    'consumer.mts',
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const id = await run(process.execPath, 'consumer.mjs', `http://127.0.0.1:${server.address().port}/v1`);
  assert.match(id, /^\d+$/);
  assert.match(await run(bin, '--help'), /interactive --help/);
  const session = ['--session', 'session', '--conversation', id];
  const result = JSON.parse(
    await run(bin, 'input', ...session, '--request-id', 'cli-1', '--prompt', 'cli-question'),
  );
  assert.equal(result.status, 'done');
  await terminalTurn();
  assert.equal(requests.length, 3);
  const transcript = await run(bin, 'transcript', ...session);
  JSON.parse(transcript);
  for (const prompt of ['library-question', 'cli-question', 'terminal-question']) {
    assert.ok(requests[2].includes(prompt));
    assert.ok(transcript.includes(prompt));
  }
  assert.ok(transcript.includes('fixture-answer-3'));
  console.log('Installed tarball passed: strict TypeScript, library → JSON CLI → terminal → JSON transcript.');
} finally {
  server.close();
  server.closeAllConnections();
  await rm(dir, { recursive: true, force: true });
}
