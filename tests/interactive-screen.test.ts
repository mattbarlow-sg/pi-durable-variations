import { describe, it, expect, vi } from 'vitest';
import { ProcessTerminal, visibleWidth } from '@earendil-works/pi-tui';
import { start, transcript } from '../src/interactive/screen.js';
import type { View } from '../src/interactive/types.js';

class FakeTerminal extends ProcessTerminal {
  input: (data: string) => void = () => {};
  override start(onInput: (data: string) => void) {
    this.input = onInput;
  }
  override stop() {}
  override write(_s: string) {}
  override get columns() {
    return 60;
  }
  override get rows() {
    return 20;
  }
}
const view: View = {
  busy: false,
  queued: 0,
  footer: 'model',
  theme: 'auto',
  rows: [
    { kind: 'user', text: 'Question' },
    { kind: 'tool', text: 'echo hi', output: 'hi' },
    { kind: 'tool', text: 'false', failed: true, output: 'failed details' },
    { kind: 'assistant', text: '**Hello** 世界\x1b]52;c;bad\x07' },
  ],
};
function testScreen() {
  const term = new FakeTerminal();
  const actions = {
    send: vi.fn(),
    quit: vi.fn(),
    recall: () => 'rescued',
    interrupt: vi.fn(),
    complete: () => [],
  };
  const screen = start(actions, term);
  screen.draw(view);
  return { screen, actions, key: term.input };
}
describe('Pi interactive screen', () => {
  it('folds successful tools but not failures, and strips terminal escapes', () => {
    const { lines, users } = transcript(view, 45, false);
    expect(users).toHaveLength(1);
    expect(lines.join('\n')).toContain('failed details');
    expect(lines.join('\n')).not.toMatch(/echo hi|52;c;bad|\*\*Hello/);
    expect(lines.every((l) => visibleWidth(l) <= 45)).toBe(true);
    expect(transcript(view, 45, true).lines.join('\n')).toContain('echo hi');
  });
  it('submits multiline text, navigates history and maps shortcuts', () => {
    const { screen, actions, key } = testScreen();
    try {
      for (const c of 'abc\ndef\r') key(c);
      expect(actions.send).toHaveBeenCalledWith('abc\ndef');
      key('\x1b[A');
      key('\r');
      expect(actions.send).toHaveBeenCalledTimes(2);
      key('\x1bp');
      expect(actions.send).toHaveBeenCalledWith('/model');
      key('\x1b');
      key('\x1b');
      expect(actions.send).toHaveBeenCalledWith('/rewind');
      key('\x04');
      expect(actions.quit).toHaveBeenCalled();
    } finally {
      screen.stop();
    }
  });
  it('filters, chooses and cancels a picker', async () => {
    const { screen, key } = testScreen();
    try {
      const selected = screen.pick('model', ['alpha', 'beta']);
      key('b');
      key('\r');
      expect(await selected).toBe('beta');
      const cancelled = screen.pick('model', ['alpha']);
      key('\x1b');
      expect(await cancelled).toBeUndefined();
    } finally {
      screen.stop();
    }
  });
  it('recalls a queued message and interrupts a busy turn', () => {
    const { screen, key, actions } = testScreen();
    try {
      screen.draw({ ...view, busy: true, queued: 1 });
      key('\x1b[A');
      key('\r');
      expect(actions.send).toHaveBeenCalledWith('rescued');
      key('\x1b');
      expect(actions.interrupt).toHaveBeenCalled();
    } finally {
      screen.stop();
    }
  });
});

it('shows Python cells and their sub-calls apart from shell commands', () => {
  const rows: View['rows'] = [
    { kind: 'tool', text: 'ls', output: 'a' },
    { kind: 'tool', text: 'x = llm_query("a")', python: true, output: '(no output)', subcalls: { count: 1, plain: true } },
    { kind: 'tool', text: 'ys = llm_query_batched(ps)', python: true, running: true, subcalls: { count: 3, done: 1, plain: false } },
  ];
  const short = transcript({ ...view, rows }, 80, false).lines.join('\n');
  expect(short).toContain('Ran 1 command, 1 Python cell · 1 sub-call · Ctrl-O details');
  expect(short).toContain('… ys = llm_query_batched(ps)');
  expect(short).toContain('↳ 3 sub-agents · 1 done');
  const long = transcript({ ...view, rows }, 80, true).lines.join('\n');
  expect(long).toContain('$ ls');
  expect(long).toContain('>>> x = llm_query("a")');
  expect(long).toContain('↳ 1 sub-call');
});
