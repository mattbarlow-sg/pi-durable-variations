/** Keep the command vocabulary independent of the terminal and session runtime.
 * Adding an entry requires implementing its canonical handler in the indicated scope. */
type Scope = 'session' | 'terminal';
type Group = 'Conversation' | 'Settings' | 'Inspect' | 'Tasks' | 'Terminal';
type Name = `/${string}`;
function command<S extends Scope, N extends Name>(
  scope: S,
  group: Group,
  name: N,
  args = '',
  aliases: readonly (Name | '?')[] = [],
) {
  return { scope, group, name, args, aliases } as const;
}

export const slashCommands = [
  command('session', 'Conversation', '/new', '', ['/clear']),
  command('session', 'Conversation', '/resume'),
  command('session', 'Conversation', '/rename', 'NAME'),
  command('session', 'Conversation', '/fork', '', ['/branch']),
  command('session', 'Conversation', '/rewind'),
  command('session', 'Conversation', '/compact', '[instructions]'),
  command('session', 'Settings', '/model', '[provider/id]'),
  command('terminal', 'Settings', '/thinking', '[level]', ['/effort']),
  command('terminal', 'Settings', '/theme', '[auto|dark|light]'),
  command('session', 'Inspect', '/status'),
  command('session', 'Inspect', '/usage'),
  command('session', 'Inspect', '/context', '[edit]'),
  command('terminal', 'Inspect', '/diff'),
  command('terminal', 'Inspect', '/copy', '[N|code]'),
  command('terminal', 'Inspect', '/export', '[file]'),
  command('terminal', 'Tasks', '/init'),
  command('terminal', 'Tasks', '/review'),
  command('terminal', 'Terminal', '/help', '', ['?']),
  command('terminal', 'Terminal', '/quit', '', ['/exit']),
] as const;

type Command = (typeof slashCommands)[number];
export type CommandName<S extends Scope> = Extract<Command, { scope: S }>['name'];

const lookup = new Map<string, Command>();
const groups = new Map<Group, string[]>();
for (const cmd of slashCommands) {
  const names = [cmd.name, ...cmd.aliases];
  for (const name of names) {
    if (lookup.has(name)) throw new Error(`Duplicate interactive command: ${name}`);
    lookup.set(name, cmd);
  }
  const labels = groups.get(cmd.group) ?? [];
  labels.push(names.join(' | ') + (cmd.args ? ` ${cmd.args}` : ''));
  groups.set(cmd.group, labels);
}

export const slashHelp = Array.from(groups, ([label, items]) => label.padEnd(15) + items.join('  ')).join('\n');

export function completeSlash(prefix: string) {
  return [...lookup.keys()].filter((name) => name.startsWith(prefix));
}

export function parseSlash(line: string) {
  const name = line.split(/\s+/, 1)[0]!;
  const cmd = lookup.get(name);
  if (cmd) return { cmd, arg: line.slice(name.length).trim() };
}
