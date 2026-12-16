import { parseArgs } from 'node:util';
import type { Loop, NativeHostConfig, ThinkingLevel } from './index.js';

/** Option metadata is shared by the executable and the interactive startup adapter. */
export interface Flags {
  required?: readonly string[];
  optional?: readonly string[];
}
const creation = ['workspace', 'model'] as const;
const settings = ['base-url', 'keep-recent-tokens', 'thinking', 'max-turns', 'loop', 'rlm-depth'] as const;
export const initFlags: Flags = { required: creation, optional: settings };
const launchFlags = ['session', ...creation];
export const interactiveFlags: Flags = { optional: [...launchFlags, ...settings, 'conversation'] };
const labels: Record<string, string> = {
  session: 'DIR',
  workspace: 'DIR',
  model: 'provider/id',
  conversation: 'ID',
  thinking: 'LEVEL',
  'max-turns': 'N',
  loop: 'react|rlm',
  'rlm-depth': 'N',
  'keep-recent-tokens': 'N',
  'base-url': 'http://127.0.0.1:PORT/v1',
};
export function synopsis(flags: Flags) {
  const option = (name: string) => `--${name} ${labels[name] ?? 'VALUE'}`;
  return [...(flags.required ?? []).map(option), ...(flags.optional ?? []).map((k) => `[${option(k)}]`)].join(' ');
}
export const interactiveSynopsis = `interactive ${synopsis({ optional: launchFlags })}`;

export const interactiveCreationOptions = synopsis({ optional: settings });

export function parseFlags(args: string[], flags: Flags) {
  const options: Record<string, { type: 'string' }> = {};
  for (const name of [...(flags.required ?? []), ...(flags.optional ?? [])]) options[name] = { type: 'string' };
  const { values } = parseArgs({ args, options, strict: true, allowPositionals: false });
  function arg(k: string) {
    const v = values[k];
    if (typeof v !== 'string' || !v.trim()) throw new Error(`Expected --${k}.`);
    return v;
  }
  function id(k: string) {
    const s = arg(k);
    const n = Number(s);
    if (!/^[1-9]\d*$/.test(s) || !Number.isSafeInteger(n)) throw new Error(`Expected positive integer --${k}.`);
    return n;
  }
  return { values, arg, id };
}
export type Parsed = ReturnType<typeof parseFlags>;

/** init requires explicit values. Interactive allows defaults and historically accepts
 * numeric spellings such as 01. NativeHost validates the resolved settings in either case. */
export function creationConfig({ values, arg, id }: Parsed, mode: 'init' | 'interactive'): NativeHostConfig {
  const value = (key: string) => (mode === 'init' ? arg(key) : values[key]);
  const number = (key: string) => (mode === 'init' ? id(key) : Number(value(key)));
  return {
    workspace: value('workspace') ?? process.cwd(),
    model: value('model') ?? 'openai/gpt-6-sol',
    ...(values['base-url'] === undefined ? {} : { baseUrl: value('base-url')! }),
    ...(values.thinking === undefined ? {} : { thinking: value('thinking') as ThinkingLevel }),
    ...(values['max-turns'] === undefined ? {} : { maxTurns: number('max-turns') }),
    ...(values['keep-recent-tokens'] === undefined ? {} : { keepRecentTokens: number('keep-recent-tokens') }),
    ...(values.loop === undefined ? {} : { loop: value('loop') as Loop }),
    // 0 is a depth: sub-calls are then plain model calls.
    ...(values['rlm-depth'] === undefined ? {} : { rlmDepth: Number(value('rlm-depth')) }),
  };
}
