import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { THINKING_LEVELS } from '../index.js';
import { interactiveSynopsis, interactiveCreationOptions } from '../cli-options.js';
import { Sessions } from './session.js';
import { follow, interrupt } from './live.js';
import { complete, help, shell } from './local.js';
import { start } from './screen.js';
import type { Row, Screen, View } from './types.js';
import { parseSlash, type CommandName } from './slash.js';

export async function interactive(args: string[]) {
  if (args.includes('--help')) {
    console.log(
      `pi-freehand ${interactiveSynopsis}
  New session options: ${interactiveCreationOptions}
  Reopen: pi-freehand interactive --session DIR [--conversation ID]\n\n${help}\n\nBash, and with --loop rlm Python, runs with your permissions, without approval. Use only trusted workspaces.`,
    );
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Interactive mode requires a terminal on stdin and stdout.');
  const sessions = await Sessions.open(args);
  try {
    await run(sessions);
  } finally {
    await sessions.close();
  }
}

export async function run(s: Sessions, openScreen = start) {
  const { promise, resolve: finish } = Promise.withResolvers<void>();
  const pending: string[] = [];
  let busy = false,
    quitting = false,
    armed = false,
    ready = false;
  let rows: Row[] = [],
    usage = '',
    theme: View['theme'] = 'auto';
  const notices: { at: number; row: Row }[] = [];
  let screen: Screen, unsubscribe: (() => Promise<void>) | undefined;
  let local: AbortController | undefined,
    generating = false;

  function draw() {
    const display = rows.slice();
    for (let i = notices.length - 1; i >= 0; i--) {
      const { at, row } = notices[i]!;
      display.splice(at, 0, row);
    }
    screen.draw({
      rows: display,
      footer: [s.model, usage, `#${s.id}`].filter(Boolean).join(' · '),
      busy,
      queued: pending.length,
      theme,
    });
  }
  function note(text: string, kind: Row['kind'] = 'info') {
    notices.push({ at: rows.length, row: { text, kind } });
    draw();
  }
  function fail(e: unknown) {
    note(e instanceof Error ? e.message : String(e), 'error');
  }
  async function watch() {
    unsubscribe = await follow(s.host, s.id, (next, meter) => {
      rows = next;
      usage = meter;
      draw();
    });
  }
  async function submit(text: string) {
    generating = true;
    try {
      await s.checkAccess();
      if (quitting) return;
      const result = await s.host.input(s.id, randomUUID(), text);
      if (result.type !== 'write' && result.status === 'unanswered')
        note(`${result.reason}: ${result.detail ?? 'No answer'}`, 'error');
    } finally {
      generating = false;
    }
  }
  async function execute(text: string) {
    if (text.startsWith('!')) {
      const share = !text.startsWith('!!'),
        command = text.slice(share ? 1 : 2).trim();
      if (!command) return;
      local = new AbortController();
      let output: string;
      try {
        output = await shell(s.workspace, command, local.signal);
      } finally {
        local = undefined;
      }
      if (share) await submit(`I ran this command:\n${command}\nOutput:\n${output}`);
      else note(`$ ${command}\n${output}`);
      return;
    }
    if (!text.startsWith('/') && text !== '?') return submit(text);
    const parsed = parseSlash(text);
    if (!parsed) throw new Error('Unknown command. Try /help');
    const { cmd, arg } = parsed;
    if (cmd.scope === 'session') return runSession(cmd.name, arg);
    return terminalHandlers[cmd.name](arg);
  }
  const terminalHandlers: Record<CommandName<'terminal'>, (arg: string) => void | Promise<void>> = {
    '/help': () => note(help),
    '/quit': () => {
      quitting = true;
    },
    '/init': (arg) => submit('Inspect this project and write an AGENTS.md for contributors. ' + arg),
    '/review': (arg) =>
      submit('Review the uncommitted changes and report any issues without editing files. ' + arg),
    '/thinking': async (arg) => {
      const choice = arg || (await screen.pick('Thinking level', [...THINKING_LEVELS]));
      if (!choice) return;
      const level = THINKING_LEVELS.find((l) => l === choice);
      if (!level) throw new Error(`Choose ${THINKING_LEVELS.join(', ')}`);
      await s.host.setThinking(s.id, level);
      return note(`Thinking: ${level}`);
    },
    '/theme': async (arg) => {
      const choice = arg || (await screen.pick('Theme', ['auto', 'light', 'dark']));
      if (!choice) return;
      if (choice !== 'auto' && choice !== 'light' && choice !== 'dark')
        throw new Error('Expected auto, light or dark');
      theme = choice;
      return;
    },
    '/diff': async () => {
      local = new AbortController();
      try {
        return note(
          await shell(s.workspace, 'git --no-pager diff --no-ext-diff --no-textconv HEAD --', local.signal),
        );
      } finally {
        local = undefined;
      }
    },
    '/copy': async (arg) => {
      const n = arg === 'code' ? 1 : Number(arg || 1);
      if (!Number.isSafeInteger(n) || n < 1) throw new Error('Usage: /copy [N|code]');
      const answer = rows.filter((r) => r.kind === 'assistant').at(-n);
      if (!answer) throw new Error('No reply to copy');
      let text = answer.text;
      if (arg === 'code') {
        const blocks = [...text.matchAll(/^```[^`\n]*\n([\s\S]*?)^```[ \t]*$/gm)].map((m) => m[1]!);
        if (!blocks.length) throw new Error('No fenced code in the last reply');
        const block = blocks.length === 1 ? blocks[0] : await screen.pick('Copy block', blocks);
        if (!block) return;
        text = block;
      }
      const [bin, ...params] =
        process.platform === 'darwin'
          ? ['pbcopy']
          : process.env.WAYLAND_DISPLAY
            ? ['wl-copy']
            : ['xclip', '-selection', 'clipboard'];
      const result = spawnSync(bin!, params, {
        input: text,
        timeout: 3000,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      if (result.status !== 0) throw new Error(`Clipboard unavailable (${bin})`);
      return note('Copied reply');
    },
    '/export': async (arg) => {
      const file = resolve(s.workspace, arg || `freehand-${Date.now()}.html`);
      const body = rows
        .map((r) => `${r.kind}\n${r.text}\n${r.output ?? ''}`)
        .join('\n\n')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;');
      await writeFile(
        file,
        `<!doctype html><meta charset=utf-8><title>Pi FreeHand</title><pre style="white-space:pre-wrap">${body}</pre>`,
        { flag: 'wx', mode: 0o600 },
      );
      return note(`Exported ${file}`);
    },
  };
  async function editContext() {
    const file = s.contextFile;
    if (!(await lstat(file).catch(() => undefined))?.isFile())
      throw new Error('No editable context yet. Send a message first.');
    const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
    screen.stop();
    try {
      const result = spawnSync('sh', ['-c', `${editor} "$1"`, 'editor', file], { stdio: 'inherit' });
      if (result.status !== 0) throw new Error('Editor failed');
    } finally {
      screen = openScreen(actions);
    }
    return 'Context edits are validated on the next submission.';
  }
  async function runSession(name: CommandName<'session'>, arg: string) {
    const before = s.host,
      id = s.id;
    await unsubscribe?.();
    unsubscribe = undefined;
    let message;
    try {
      message = await s.runCommand(name, arg, (title, items) => screen.pick(title, items), editContext);
    } finally {
      if (before !== s.host || id !== s.id) {
        rows = [];
        notices.length = 0;
        usage = '';
      }
      await watch();
    }
    if (message) note(message);
  }
  // Only the foreground task owns the host. Never move queued text across a session switch.
  async function send(text: string) {
    if (quitting || !text.trim()) return;
    if (!ready) {
      pending.push(text);
      return;
    }
    if (busy) {
      if (!generating || text.startsWith('/') || text.startsWith('!'))
        return note('Wait for the current operation to finish.');
      pending.push(text);
      draw();
      return;
    }
    busy = true;
    draw();
    try {
      await execute(text);
    } catch (e) {
      fail(e);
    } finally {
      busy = false;
      armed = false;
      draw();
      if (quitting) finish();
      else if (pending.length) void send(pending.shift()!);
    }
  }
  function cancel() {
    pending.length = 0;
    local?.abort();
    if (generating) void interrupt(s.host, s.id).catch(fail);
    draw();
  }
  function quit() {
    if (busy && !armed) {
      armed = true;
      note('Press Ctrl-D again to interrupt and quit.');
      return;
    }
    quitting = true;
    if (busy) cancel();
    else finish();
  }
  function terminate() {
    armed = true;
    quit();
  }
  const actions: Parameters<typeof start>[0] = {
    send,
    quit,
    interrupt: cancel,
    complete: (word) => complete(s.workspace, word),
    recall: () => {
      const last = pending.pop();
      draw();
      return last;
    },
  };
  screen = openScreen(actions);
  process.on('SIGTERM', terminate).on('SIGHUP', terminate).on('SIGINT', cancel);
  try {
    // With the RLM loop the model's tool is a Python REPL, and bash is a function of it.
    note(`Pi FreeHand · ${s.workspace}\n${s.host.config.loop === 'rlm' ? 'Python and bash run' : 'Bash runs'} without approval · /help for commands`);
    await watch();
    await s.checkAccess().catch(fail);
    ready = true;
    // A turn that was running when the session was last closed goes on by itself: show it and wait for it.
    if (await s.host.pending(s.id)) {
      busy = generating = true;
      draw();
      void s.host
        .resume(s.id)
        .catch(fail)
        .finally(() => {
          busy = generating = false;
          draw();
          if (quitting) finish();
          else if (pending.length) void send(pending.shift()!);
        });
    } else if (pending.length) void send(pending.shift()!);
    await promise;
  } finally {
    process.off('SIGTERM', terminate).off('SIGHUP', terminate).off('SIGINT', cancel);
    try {
      await unsubscribe?.();
    } finally {
      screen.stop();
    }
  }
}
