import { expect, it } from 'vitest';
import { complete, help } from '../src/interactive/local.js';
import { parseSlash, slashCommands } from '../src/interactive/slash.js';

it('lists exactly the registered slash names in completion and routes all help entries and aliases', () => {
  const completions = complete('.', '/');
  const names = slashCommands.flatMap((cmd) => [cmd.name, ...cmd.aliases]);
  expect(completions).toEqual(names.filter((name) => name.startsWith('/')));
  // Key hints like PgUp/PgDn must never register /PgDn as a command.
  expect(completions).not.toContain('/PgDn');
  for (const cmd of slashCommands) {
    for (const name of [cmd.name, ...cmd.aliases]) {
      expect(help).toContain(name);
      expect(parseSlash(`${name}  two  words `)).toEqual({ cmd, arg: 'two  words' });
      if (name.startsWith('/')) expect(complete('.', name)).toContain(name);
    }
  }
  expect(parseSlash('/unknown')).toBeUndefined();
});

it.each([
  ['/clear', '/new', 'session'],
  ['/branch', '/fork', 'session'],
  ['/effort', '/thinking', 'terminal'],
  ['/exit', '/quit', 'terminal'],
  ['?', '/help', 'terminal'],
])('routes %s to %s in the %s adapter', (alias, name, scope) => {
  expect(parseSlash(alias)?.cmd).toMatchObject({ name, scope });
});
