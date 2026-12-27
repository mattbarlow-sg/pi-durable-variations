/** Skills as upstream FreeHand has them: what is found, and the words the model is given. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  contextBlock,
  frontMatter,
  skillDirs,
  skills,
  skillsBlock,
  skillsContext,
  useSkillMessage,
} from '../src/index.js';

async function folder(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'pi-freehand-skills-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
async function skill(root: string, name: string, text: string) {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, 'SKILL.md'), text);
}

it('reads the lines that open a SKILL.md as upstream front_matter does', () => {
  expect(frontMatter('---\nname: release\ndescription: >\n  Cut a release:\n  tag, build, publish.\n---\n# Steps\n')).toEqual({
    name: 'release',
    description: 'Cut a release: tag, build, publish.',
  });
  expect(frontMatter('---\ndescription: "Write and test a schema migration"\n---\nbody\n')).toEqual({
    description: 'Write and test a schema migration',
  });
  // A value keeps what follows its first colon; a comment, a line without a colon and a line without a key are passed over.
  expect(frontMatter("---\r\n# a note: not a key\r\nname: 'a: b'\r\nno colon here\r\n: no key\r\nempty:\r\n---\r\nname: later\r\n")).toEqual({
    name: 'a: b',
    empty: '',
  });
  // An indented line before any key is read as a key of its own, as upstream reads it.
  expect(frontMatter('---\n  indented: first\nkey: |-\n\tone\n  two\n')).toEqual({ indented: 'first', key: 'one two' });
  // No opening line, no front matter.
  expect(frontMatter('name: release\n---\n')).toEqual({});
  expect(frontMatter('')).toEqual({});
  expect(frontMatter(' --- \nname: x')).toEqual({ name: 'x' });
  // Quotes come off as one pair around the whole value; a `---` that is indented does not close the header.
  expect(frontMatter('---\na: "it\'s"\nb: \'\'both\'\'\nc: "open\nd: don\'t\n ---\ne: "\n---\nf: after\n')).toEqual({
    a: "it's",
    b: "'both'",
    c: '"open',
    d: "don't ---",
    e: '"',
  });
});

it('finds each skill once, the later folder over the earlier, and tells the model in upstream words', async () => {
  await folder(async (root) => {
    const mine = join(root, 'home', 'skills');
    const theirs = join(root, 'work', '.agents', 'skills');
    await skill(mine, 'release', '---\nname: release\ndescription: >\n  Cut a release:\n  tag, build, publish.\n---\n# Steps\n');
    await skill(mine, 'shared', '---\ndescription: mine\n---\n');
    await skill(theirs, 'db-migrations', '---\ndescription: "Write and test a schema migration"\n---\nbody\n');
    await skill(theirs, 'shared', '---\ndescription: theirs\n---\n');
    await skill(theirs, 'by-hand', '---\nname: manual\ndescription: only run by hand\ndisable-model-invocation: TRUE\n---\n');
    await mkdir(join(theirs, 'not-a-skill'));
    await writeFile(join(theirs, 'a-file'), 'not a directory');

    // Upstream's places: the person's own, then two under each base, a base named twice looked in once.
    const dirs = skillDirs(join(root, 'home'), [join(root, 'work'), join(root, 'work')]);
    expect(dirs).toEqual([mine, theirs, join(root, 'work', '.freehand', 'skills')]);
    expect(skillDirs(undefined)).toEqual([]);
    // With the person's home: the skills shared between agents come first where FreeHand's folder is its
    // `.freehand`, and the home itself is no project.
    const person = join(root, 'person');
    expect(skillDirs(join(person, '.freehand'), [person, join(root, 'work')], person)).toEqual([
      join(person, '.agents', 'skills'),
      join(person, '.freehand', 'skills'),
      theirs,
      join(root, 'work', '.freehand', 'skills'),
    ]);
    expect(skillDirs(join(root, 'elsewhere'), [], person)).toEqual([join(root, 'elsewhere', 'skills')]);

    const found = await skills(dirs);
    expect(found).toEqual([
      { name: 'release', description: 'Cut a release: tag, build, publish.', path: join(mine, 'release', 'SKILL.md'), modelInvocation: true },
      { name: 'shared', description: 'theirs', path: join(theirs, 'shared', 'SKILL.md'), modelInvocation: true },
      { name: 'manual', description: 'only run by hand', path: join(theirs, 'by-hand', 'SKILL.md'), modelInvocation: false },
      { name: 'db-migrations', description: 'Write and test a schema migration', path: join(theirs, 'db-migrations', 'SKILL.md'), modelInvocation: true },
    ]);

    // The model is told the name, the description and the path, and nothing of the file itself.
    const block = skillsBlock(found);
    expect(block).toBe(
      '<skills>\nInstructions the person keeps for particular kinds of task, one file each. Read a file when your task matches its description.\n' +
        `- release: Cut a release: tag, build, publish. (${join(mine, 'release', 'SKILL.md')})\n` +
        `- shared: theirs (${join(theirs, 'shared', 'SKILL.md')})\n` +
        `- db-migrations: Write and test a schema migration (${join(theirs, 'db-migrations', 'SKILL.md')})\n` +
        '</skills>',
    );
    expect(block).not.toContain('# Steps');
    expect(block).not.toContain('manual');
    expect(await skillsContext(dirs)).toBe(`<context>\n${block}\n</context>\n\n`);

    // A skill the model is not told of can still be asked for by name.
    expect(useSkillMessage(found[2]!, '  for 2.0  ')).toBe(
      `Use the \`manual\` skill: read ${join(theirs, 'by-hand', 'SKILL.md')} first and follow it.\n\nfor 2.0`,
    );
    expect(useSkillMessage({ name: 'Release', path: '/s/SKILL.md' })).toBe('Use the `release` skill: read /s/SKILL.md first and follow it.');
  });
});

it('adds nothing where there is no skill to tell of', async () => {
  await folder(async (root) => {
    expect(await skills([join(root, 'missing')])).toEqual([]);
    expect(skillsBlock([])).toBe('');
    expect(contextBlock(['', ''])).toBe('');
    expect(await skillsContext([join(root, 'missing')])).toBe('');
    await skill(join(root, 'skills'), 's1', '---\ndescription: one\ndisable-model-invocation: yes\n---\n');
    expect(await skillsContext([join(root, 'skills')])).toBe('');
  });
});

it('names a skill by the path the shell of the model reaches it by', async () => {
  await folder(async (root) => {
    // A SKILL.md without front matter is a skill by the name of its directory; a long description is cut at 500.
    await skill(root, 'plain', '# No front matter\n');
    await skill(root, 'long', `---\ndescription: ${'word '.repeat(200)}\n---\n`);
    const found = await skills([{ folder: root, shownAs: '/mnt/skills/' }]);
    expect(found.map((each) => [each.name, each.path])).toEqual([
      ['long', '/mnt/skills/long/SKILL.md'],
      ['plain', '/mnt/skills/plain/SKILL.md'],
    ]);
    expect(found[0]!.description).toBe('word '.repeat(100).slice(0, 500));
    expect(found[1]!.description).toBe('');
    expect(contextBlock(['<environment>\ncwd: /work\n</environment>', skillsBlock(found)])).toBe(
      '<context>\n<environment>\ncwd: /work\n</environment>\n<skills>\nInstructions the person keeps for particular kinds of task, one file each. Read a file when your task matches its description.\n' +
        `- long: ${found[0]!.description} (/mnt/skills/long/SKILL.md)\n- plain:  (/mnt/skills/plain/SKILL.md)\n</skills>\n</context>\n\n`,
    );
  });
});

it('reads the first 64 KiB of a SKILL.md, and does not tell the model of a skill whose header it did not see close', async () => {
  await folder(async (root) => {
    const pad = (n: number) => `pad: ${'x'.repeat(n)}\n`;
    // The header closes within the limit, with a byte order mark before it.
    await skill(root, 'a-closed', `\ufeff---\nname: closed\n${pad(60_000)}description: far down\n---\n`);
    // The header is longer than what is read: a later `disable-model-invocation` could be out of sight.
    await skill(root, 'b-open', `---\nname: open\n${pad(70_000)}disable-model-invocation: true\n---\n`);
    // A line the limit cuts is left out, so it cannot name the skill by half a name.
    await skill(root, 'c-cut', `---\n${pad(64 * 1024 - 4 - 5 - 1 - 10)}name: ${'n'.repeat(40)}\n---\n`);
    await mkdir(join(root, 'd-folder', 'SKILL.md'), { recursive: true });
    expect((await skills([root])).map(({ name, description, modelInvocation }) => ({ name, description, modelInvocation }))).toEqual([
      { name: 'closed', description: 'far down', modelInvocation: true },
      { name: 'open', description: '', modelInvocation: false },
      { name: 'c-cut', description: '', modelInvocation: false },
    ]);
  });
});
