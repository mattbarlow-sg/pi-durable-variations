import {
  Editor,
  Markdown,
  ProcessTerminal,
  TuiMainScreen,
  parseKey,
  decodePrintableKey,
  truncateToWidth,
  wrapTextWithAnsi,
  type Terminal,
} from '@earendil-works/pi-tui';
import { stripVTControlCharacters } from 'node:util';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import type { Actions, Screen, View } from './types.js';

const style = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
const dim = style('2'),
  bold = style('1'),
  error = style('31');
function clean(s: string) {
  return stripVTControlCharacters(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ');
}
function accent(theme: View['theme']) {
  return style(theme === 'light' ? '38;5;25' : theme === 'dark' ? '38;5;215' : '36');
}

export function transcript(view: View, width: number, expanded: boolean) {
  const lines: string[] = [],
    users: number[] = [];
  const ink = accent(view.theme);
  const plain = (s: string) => lines.push(...wrapTextWithAnsi(s, width));
  // Tool calls that are not shown one by one: shell commands, cells of Python (the RLM loop), and their sub-calls.
  let count = 0, cells = 0, made = 0, plainCalls = false;
  const some = (n: number, word: string) => `${n} ${word}${n > 1 ? 's' : ''}`;
  const sub = (plainCall: boolean) => (plainCall ? 'sub-call' : 'sub-agent');
  const flush = () => {
    const ran = [...(count ? [some(count, 'command')] : []), ...(cells ? [some(cells, 'Python cell')] : [])];
    if (ran.length) plain(dim(`  ↳ Ran ${ran.join(', ')}${made ? ` · ${some(made, sub(plainCalls))}` : ''} · Ctrl-O details`));
    count = cells = made = 0;
  };
  for (const row of view.rows) {
    const text = clean(row.text);
    if (row.kind === 'tool' && !expanded && !row.failed && !row.running) {
      if (row.python) cells++;
      else count++;
      if (row.subcalls) {
        made += row.subcalls.count;
        plainCalls = row.subcalls.plain;
      }
      continue;
    }
    flush();
    switch (row.kind) {
      case 'tool': {
        // Python code has Python's prompt, a shell command the shell's.
        plain((row.failed ? error : dim)(`  ${row.running ? '…' : row.python ? '>>>' : '$'} ${text}`));
        if (row.subcalls) {
          const { count: n, done, plain: plainCall } = row.subcalls;
          plain(dim(`  ↳ ${some(n, sub(plainCall))}${row.running ? ` · ${done ?? 0} done` : ''}`));
        }
        if (row.output) {
          const out = clean(row.output);
          plain(dim(expanded ? out : out.split('\n').slice(-4).join('\n').slice(-500)));
        }
        break;
      }
      case 'assistant': {
        const markdown = new Markdown(text, 0, 0, {
          heading: bold,
          link: ink,
          linkUrl: dim,
          code: ink,
          codeBlock: (s) => s,
          codeBlockBorder: dim,
          quote: dim,
          quoteBorder: ink,
          hr: dim,
          listBullet: ink,
          bold,
          italic: style('3'),
          strikethrough: style('9'),
          underline: style('4'),
        });
        lines.push('', ...markdown.render(width));
        break;
      }
      case 'user':
        lines.push('');
        users.push(lines.length);
        plain(ink(`❯ ${text}`));
        break;
      case 'edit':
        plain(dim('  ◆ ' + text));
        break;
      case 'error':
        plain(error(text));
        break;
      case 'info':
        plain(text);
        break;
    }
  }
  flush();
  return { lines, users };
}

type Choice = {
  title: string;
  items: string[];
  query: string;
  at: number;
  done: (item: string | undefined) => void;
};
function matches(menu: Choice) {
  return menu.items.filter((i) => i.toLowerCase().includes(menu.query.toLowerCase()));
}

export function start(actions: Actions, terminal: Terminal = new ProcessTerminal()): Screen {
  const tui = new TuiMainScreen(terminal);
  let view: View = { rows: [], footer: '', busy: false, queued: 0, theme: 'auto' };
  let detected: View['theme'] = 'auto',
    stopped = false;
  const palette = () => (view.theme === 'auto' ? detected : view.theme);
  const ink = (s: string) => accent(palette())(s);
  const editor = new Editor(
    tui,
    {
      borderColor: ink,
      selectList: { selectedPrefix: ink, selectedText: bold, description: dim, scrollInfo: dim, noMatch: dim },
    },
    { paddingX: 1, autocompleteMaxVisible: 6 },
  );
  const history: string[] = [];
  let menu: Choice | undefined,
    expanded = false,
    offset = 0,
    started = 0,
    escapeAt = 0,
    notice = '',
    external = false,
    ctrlX = false;
  let cache: ReturnType<typeof transcript> | undefined,
    cacheWidth = 0;
  const invalidate = () => {
    cache = undefined;
    editor.invalidate();
  };
  editor.onSubmit = (text) => {
    if (!text) return;
    editor.addToHistory(text);
    history.unshift(text);
    offset = 0;
    actions.send(text);
  };
  editor.setAutocompleteProvider({
    triggerCharacters: ['/', '@'],
    async getSuggestions(lines, row, col) {
      const word = lines[row]?.slice(0, col).match(/(?:^|\s)([\/@]\S*)$/)?.[1];
      if (!word) return null;
      const items = actions.complete(word).map((value) => ({ label: value, value }));
      return items.length ? { prefix: word, items } : null;
    },
    applyCompletion(lines, row, col, item, prefix) {
      const result = lines.slice(),
        line = lines[row]!;
      const value = item.value + (item.value.endsWith('/') ? '' : ' ');
      result[row] = line.slice(0, col - prefix.length) + value + line.slice(col);
      return { lines: result, cursorLine: row, cursorCol: col - prefix.length + value.length };
    },
  });
  function choose(title: string, items: string[], done: Choice['done']) {
    menu = { title, items, query: '', at: 0, done };
    tui.requestRender();
  }
  function menuKey(data: string, key: string | undefined, choice: Choice) {
    const list = matches(choice);
    switch (key) {
      case 'ctrl+c':
      case 'escape':
      case 'enter':
      case 'ctrl+d':
        menu = undefined;
        choice.done(key === 'enter' ? list[choice.at] : undefined);
        break;
      case 'up':
      case 'down':
        choice.at = (choice.at + (key === 'up' ? -1 : 1) + list.length) % (list.length || 1);
        break;
      case 'backspace':
        choice.query = Array.from(choice.query).slice(0, -1).join('');
        choice.at = 0;
        break;
      default:
        choice.query += decodePrintableKey(data) ?? (/^[^\x00-\x1f\x7f]$/u.test(data) ? data : '');
        choice.at = 0;
    }
  }
  function editExternally() {
    const dir = mkdtempSync(join(tmpdir(), 'pi-input-'));
    const file = join(dir, 'prompt.md');
    external = true;
    tui.stop();
    try {
      writeFileSync(file, editor.getExpandedText(), { mode: 0o600 });
      const result = spawnSync(process.env.VISUAL || process.env.EDITOR || 'vi', [file], { stdio: 'inherit' });
      if (result.status === 0) editor.setText(readFileSync(file, 'utf8').trimEnd());
      else notice = 'Could not edit message. Set VISUAL to an editor executable.';
    } finally {
      external = false;
      tui.start();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  function handleInput(data: string) {
    const key = data === '\x1bp' ? 'alt+p' : data === '\n' ? 'ctrl+j' : parseKey(data);
    notice = '';
    if (menu) return menuKey(data, key, menu);
    if (ctrlX) {
      ctrlX = false;
      if (key === 'ctrl+e') return editExternally();
    }
    if (key === 'ctrl+x') {
      ctrlX = true;
      return;
    }
    if (
      editor.capturesViewportInput &&
      ['escape', 'up', 'down', 'enter', 'pageUp', 'pageDown'].includes(key ?? '')
    )
      return editor.handleInput(data);
    const page = Math.max(1, terminal.rows - 7);
    switch (key) {
      case 'ctrl+d':
        return actions.quit();
      case 'ctrl+c':
        return actions.interrupt();
      case 'escape': {
        if (view.busy) return actions.interrupt();
        const now = Date.now();
        if (now - escapeAt < 550) {
          escapeAt = 0;
          if (editor.getText()) {
            editor.addToHistory(editor.getExpandedText());
            editor.setText('');
          } else actions.send('/rewind');
        } else escapeAt = now;
        return;
      }
      case 'alt+p':
        return actions.send('/model');
      case 'ctrl+j':
      case 'alt+enter':
        return editor.insertTextAtCursor('\n');
      case 'ctrl+o':
        expanded = !expanded;
        invalidate();
        return;
      case 'ctrl+l':
        tui.requestRender(true);
        return;
      case 'ctrl+g':
        return editExternally();
      case 'ctrl+v':
        notice = 'Use terminal paste for text. Reference images by @path.';
        return;
      case 'ctrl+r':
        return choose('History', history, (t) => {
          if (t) editor.setText(t);
        });
      case 'ctrl+f': {
        const lines = cache?.lines ?? [];
        const choices = lines
          .map((s, i) => `${i + 1}  ${clean(s).trim()}`)
          .filter((s) => s.trim().includes(' '))
          .reverse();
        return choose('Find in conversation', choices, (s) => {
          if (s) offset = lines.length - parseInt(s, 10);
        });
      }
      case 'pageUp':
        offset += page;
        return;
      case 'pageDown':
        offset = Math.max(0, offset - page);
        return;
      case 'end':
        if (offset) {
          offset = 0;
          return;
        }
        break;
      case 'alt+up':
      case 'ctrl+up':
      case 'alt+down':
      case 'ctrl+down': {
        if (!cache) return;
        const pos = cache.lines.length - 1 - offset;
        const at = key.endsWith('up') ? cache.users.findLast((i) => i < pos) : cache.users.find((i) => i > pos);
        offset = at === undefined ? 0 : cache.lines.length - at - 1;
        return;
      }
      case 'up':
        if (!editor.getText() && view.queued) {
          const t = actions.recall();
          if (t) {
            editor.setText(t);
            return;
          }
        }
        break;
    }
    editor.handleInput(data);
  }
  function render(width: number) {
    if (!cache || width !== cacheWidth) {
      cache = transcript({ ...view, theme: palette() }, width, expanded);
      cacheWidth = width;
    }
    const { lines } = cache;
    const bottom: string[] = [];
    if (menu) {
      const list = matches(menu),
        first = Math.max(0, menu.at - 5);
      bottom.push(ink(`${clean(menu.title)} › ${clean(menu.query)}  `) + dim(`${list.length} · ↑↓ Enter Esc`));
      list.slice(first, first + 7).forEach((s, i) => {
        const label = clean(s).replaceAll('\n', ' ');
        bottom.push(first + i === menu!.at ? ink(`❯ ${label}`) : '  ' + label);
      });
    } else {
      const current = view.rows.findLast((r) => r.running);
      const status = view.busy
        ? `◌ ${Math.floor((Date.now() - started) / 1000)}s · ${current ? clean(current.text).split('\n')[0] : 'Working'} · Esc stop`
        : '';
      bottom.push(dim(notice || status || ' '), ...editor.render(width));
    }
    bottom.push(
      dim(
        [view.queued ? `${view.queued} queued` : '', offset ? 'End ↓' : '', clean(view.footer)]
          .filter(Boolean)
          .join(' · '),
      ),
    );
    offset = Math.min(offset, Math.max(0, lines.length - 1));
    const visible = offset
      ? lines.slice(
          Math.max(0, lines.length - offset - Math.max(1, terminal.rows - bottom.length)),
          lines.length - offset,
        )
      : lines;
    return visible.concat(bottom).map((line) => truncateToWidth(line, width));
  }
  const component = { render, invalidate, handleInput };
  editor.focused = true;
  tui.addChild(component);
  tui.setFocus(component);
  tui.start();
  function detect(scheme: 'light' | 'dark') {
    if (stopped || detected === scheme) return;
    detected = scheme;
    if (view.theme === 'auto') {
      invalidate();
      tui.requestRender();
    }
  }
  const unsubscribe = tui.onTerminalColorSchemeChange(detect);
  tui.setTerminalColorSchemeNotifications(true);
  void tui.queryTerminalColors({ timeoutMs: 250 }).then(({ background }) => {
    if (background)
      detect(299 * background.r + 587 * background.g + 114 * background.b > 128000 ? 'light' : 'dark');
  });
  const timer = setInterval(() => {
    if (view.busy && !external) tui.requestRender();
  }, 1000);
  return {
    draw(next) {
      if (!view.busy && next.busy) started = Date.now();
      view = next;
      cache = undefined;
      tui.requestRender();
    },
    pick(title, items) {
      return new Promise((resolve) => choose(title, items, resolve));
    },
    stop() {
      stopped = true;
      unsubscribe();
      tui.setTerminalColorSchemeNotifications(false);
      clearInterval(timer);
      menu?.done(undefined);
      tui.stop();
    },
  };
}
