#!/usr/bin/env node
import type { Cursor, EntryId } from '@earendil-works/pi-durable';
import { NativeHost, ROOT_CONVERSATION_ID, modelRef } from './index.js';
import {
  creationConfig,
  initFlags,
  interactiveSynopsis,
  parseFlags,
  synopsis,
  type Flags,
  type Parsed,
} from './cli-options.js';

/** Every JSON command owns one host lease, including the error path. */
function native<T>(
  mode: 'create' | 'read' | 'write',
  flags: Flags,
  execute: (host: NativeHost, options: Parsed) => Promise<T>,
) {
  return {
    kind: 'native' as const,
    synopsis: synopsis(flags),
    async run(args: string[]) {
      const parsed = parseFlags(args, { ...flags, required: ['session', ...(flags.required ?? [])] });
      const host = await NativeHost.open(
        parsed.arg('session'),
        mode === 'create' ? { create: creationConfig(parsed, 'init') } : { readOnly: mode === 'read' },
      );
      try {
        return await execute(host, parsed);
      } finally {
        await host.close();
      }
    },
  };
}
/** With the RLM loop a turn's result also has `final`: the answer its FINAL(...) or FINAL_VAR(...) stands for. */
async function answered<T extends { type: string; status: string }>(host: NativeHost, id: number, turn: Promise<T>) {
  const result = await turn;
  if (host.config.loop !== 'rlm' || result.type === 'write' || result.status !== 'done' || !('answer' in result)) return result;
  return { ...result, final: await host.final(id, result.answer as number) };
}
const conversation = (...optional: string[]): Flags => ({ required: ['conversation'], optional });
const request = { required: ['conversation', 'request-id'] };
const commands = {
  interactive: {
    kind: 'terminal' as const,
    synopsis: interactiveSynopsis,
    async run(args: string[]) {
      const { interactive } = await import('./interactive/index.js');
      await interactive(args);
    },
  },
  init: native('create', initFlags, async () => ({ conversationId: ROOT_CONVERSATION_ID })),
  reset: native('write', conversation('handoff'), (h, { id, values }) =>
    h.reset(id('conversation'), values.handoff),
  ),
  configure: native('write', conversation('instructions', 'model'), (h, { id, values, arg }) =>
    h.configure(id('conversation'), {
      ...(values.instructions === undefined ? {} : { instructions: values.instructions }),
      ...(values.model === undefined ? {} : { model: arg('model') }),
    }),
  ),
  compact: native('write', conversation('instructions'), (h, { id, values }) =>
    h.compact(id('conversation'), values.instructions),
  ),
  window: native('read', conversation('min', 'max', 'from'), (h, { id, values }) =>
    h.window(id('conversation'), {
      ...(values.from === undefined ? {} : { from: id('from') as EntryId }),
      ...(values.min === undefined ? {} : { min: id('min') }),
      ...(values.max === undefined ? {} : { max: id('max') }),
    }),
  ),
  inspect: native('read', {}, (h) => h.inspect()),
  entries: native(
    'read',
    { required: ['conversation', 'limit'], optional: ['min-entry', 'max-entry', 'order', 'cursor'] },
    (h, { id, values, arg }) => {
      const order = values.order;
      if (order !== undefined && order !== 'ascending' && order !== 'descending')
        throw new Error('Expected --order ascending or descending.');
      let cursor: Cursor | undefined;
      if (values.cursor !== undefined) {
        const parsed = JSON.parse(arg('cursor'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          throw new Error('Expected a JSON cursor object returned as next.');
        cursor = parsed;
      }
      return h.entries(
        id('conversation'),
        {
          ...(order !== undefined ? { order } : {}),
          ...(values['min-entry'] !== undefined ? { minEntryId: id('min-entry') as EntryId } : {}),
          ...(values['max-entry'] !== undefined ? { maxEntryId: id('max-entry') as EntryId } : {}),
        },
        id('limit'),
        cursor,
      );
    },
  ),
  transcript: native('read', conversation('at'), (h, { id, values }) =>
    h.transcript(id('conversation'), values.at === undefined ? undefined : id('at')),
  ),
  context: native('read', conversation('at'), (h, { id, values }) =>
    h.context(id('conversation'), values.at === undefined ? undefined : id('at')),
  ),
  fork: native(
    'write',
    { required: ['conversation', 'at'], optional: ['instructions', 'model', 'max-turns'] },
    (h, { id, values, arg }) =>
      h.fork(id('conversation'), id('at'), {
        agent: {
          ...(values.instructions === undefined ? {} : { instructions: values.instructions }),
          ...(values.model === undefined ? {} : { model: modelRef(arg('model')) }),
          ...(values['max-turns'] === undefined ? {} : { maxTurns: id('max-turns') }),
        },
      }),
  ),
  input: native('write', { required: [...request.required, 'prompt'] }, (h, { id, arg }) =>
    answered(h, id('conversation'), h.input(id('conversation'), arg('request-id'), arg('prompt'))),
  ),
  continue: native('write', request, (h, { id, arg }) =>
    answered(h, id('conversation'), h.continue(id('conversation'), arg('request-id'))),
  ),
  pending: native('write', conversation(), async (h, { id }) => ({ pending: (await h.pending(id('conversation'))) ?? null })),
  resume: native('write', conversation('request-id'), (h, { id, values, arg }) =>
    answered(h, id('conversation'), h.resume(id('conversation'), values['request-id'] === undefined ? undefined : arg('request-id'))),
  ),
};

const usage = [
  'FreeHand — native Pi Durable sessions',
  '',
  'Interactive terminal:',
  `  ${commands.interactive.synopsis}`,
  '  Start a new session, or reopen one with --session DIR.',
  '  Run pi-freehand interactive --help for controls and options.',
  '',
  'Native JSON commands (each requires --session DIR):',
  ...Object.entries(commands)
    .filter(([, spec]) => spec.kind === 'native')
    .map(([name, spec]) => `  ${name} ${spec.synopsis}`.trimEnd()),
].join('\n');

function lookup(name: string | undefined) {
  if (!name || !Object.hasOwn(commands, name)) throw new Error(usage);
  return commands[name as keyof typeof commands];
}
/** Programmatic JSON adapter never opens a terminal. */
export async function runNativeCli([name, ...args]: string[]) {
  const command = lookup(name);
  if (command.kind !== 'native') throw new Error(usage);
  return command.run(args);
}
async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  const command = lookup(args[0]);
  const result = await command.run(args.slice(1));
  if (command.kind === 'native') console.log(JSON.stringify(result));
}
if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
