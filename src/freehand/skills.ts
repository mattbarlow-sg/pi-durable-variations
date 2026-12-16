/**
 * Skills, as upstream FreeHand has them: a skill is a directory with a `SKILL.md` that opens with its name and
 * description (the Agent Skills format). The model is told each skill's name, description and path once, in the
 * first message of a session, and reads the file itself with bash when a task matches. Nothing of a skill is in the
 * context until then.
 *
 * Source: https://github.com/microsoft/FreeHand at the commit in `UPSTREAM`, `src/freehand/session.py`
 * (`front_matter`, `skill_dirs`, `skills`, `context_block`) and `src/freehand/usercommands.py` (`expand`), MIT
 * License, Copyright (c) Microsoft Corporation. Each export names the upstream symbol it ports.
 *
 * Upstream decides where to look from its own home folder, the current directory and whether the person trusts
 * the folder. Here the host names the folders: this module asks no one and reads no settings.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** One skill as `skills` finds it. */
export type Skill = {
  /** `name:` of the SKILL.md, else the name of its directory. */
  name: string;
  /** `description:` on one line, at most 500 characters. */
  description: string;
  /** The SKILL.md as the model reaches it with bash. */
  path: string;
  /** False when the SKILL.md says `disable-model-invocation: true`: the model is not told of it. */
  modelInvocation: boolean;
};

/**
 * A folder that holds skills, one directory each. A string is a folder the host and the model both reach by the
 * same path. Where the model's shell sees the folder somewhere else (a container, a sandbox with its own mounts),
 * `folder` is where the host reads it and `shownAs` is the same folder as the model's shell names it.
 */
export type SkillFolder = string | { folder: string; shownAs: string };

const SKILL_FILE = 'SKILL.md';
/** Python's `str.splitlines`: the line ends it knows, and no empty last line. */
function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}
const firstCharacters = (text: string, n: number) => (text.length <= n ? text : Array.from(text).slice(0, n).join(''));

/**
 * `front_matter`: the `key: value` lines between the two `---` lines that open a SKILL.md. A value may be quoted,
 * or run over indented lines after `>` or `|`. Nothing else of YAML is read.
 */
export function frontMatter(text: string): Record<string, string> {
  const lines = splitLines(text);
  if (!lines.length || lines[0]!.trim() !== '---') return {};
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let key: string | undefined;
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break;
    if (key && (line[0] === ' ' || line[0] === '\t')) {
      out[key] = `${out[key]} ${line.trim()}`.trim();
      continue;
    }
    const at = line.indexOf(':');
    if (at < 0) continue;
    const name = line.slice(0, at);
    if (!name.trim() || name.trimStart().startsWith('#')) continue;
    key = name.trim();
    const value = line.slice(at + 1).trim();
    out[key] = ['>', '|', '>-', '|-'].includes(value) ? '' : value.replace(/^["']+|["']+$/g, '');
  }
  return { ...out };
}

/** `_model_invocation`. */
const modelInvocation = (value: string | undefined) => !['true', 'yes', '1'].includes((value ?? '').trim().toLowerCase());

/**
 * `skill_dirs`: where upstream looks. The person's own skills (`<home>/skills`), then, for each base the host
 * names (upstream: the repository's root and the current directory, in a folder the person trusts),
 * `<base>/.agents/skills` and `<base>/.freehand/skills`. A base named twice is looked in once.
 */
export function skillDirs(home: string | undefined, bases: readonly string[] = []): string[] {
  const dirs = home === undefined ? [] : [join(home, 'skills')];
  for (const base of new Set(bases)) dirs.push(join(base, '.agents', 'skills'), join(base, '.freehand', 'skills'));
  return dirs;
}

/**
 * `skills`: every skill in the folders, in the order found. One entry per name; a later folder replaces an
 * earlier one and keeps its place. A folder that is not there, or a SKILL.md that cannot be read, is passed over.
 */
export async function skills(folders: readonly SkillFolder[]): Promise<Skill[]> {
  const found = new Map<string, Skill>();
  for (const each of folders) {
    const folder = typeof each === 'string' ? each : each.folder;
    const shownAs = typeof each === 'string' ? each : each.shownAs;
    let names: string[];
    try {
      names = (await readdir(folder)).sort();
    } catch {
      continue;
    }
    for (const directory of names) {
      let text: string;
      try {
        text = await readFile(join(folder, directory, SKILL_FILE), 'utf8');
      } catch {
        continue;
      }
      const meta = frontMatter(firstCharacters(text, 8000));
      const name = meta.name || directory;
      found.set(name, {
        name,
        description: firstCharacters((meta.description ?? '').split(/\s+/).filter(Boolean).join(' '), 500),
        path: `${shownAs.replace(/\/+$/, '')}/${directory}/${SKILL_FILE}`,
        modelInvocation: modelInvocation(meta['disable-model-invocation']),
      });
    }
  }
  return [...found.values()];
}

/**
 * `context_block`, its skills part: one line per skill the model may be told of, under upstream's words.
 * Empty when there is none, so a session without skills starts as it always did.
 */
export function skillsBlock(found: readonly Skill[]): string {
  const listed = found.filter((skill) => skill.modelInvocation);
  if (!listed.length) return '';
  const rows = listed.map((skill) => `- ${skill.name}: ${skill.description} (${skill.path})`).join('\n');
  return (
    '<skills>\nInstructions the person keeps for particular kinds of task, one file each. Read a ' +
    `file when your task matches its description.\n${rows}\n</skills>`
  );
}

/**
 * `context_block`, its frame: what stands before the person's words in the first message of a session. Upstream
 * puts its environment lines, the instruction files, the skills and its MCP note in it; this port fills it with
 * the parts the host gives, which are usually `skillsBlock` alone. Empty when no part has anything in it.
 */
export function contextBlock(parts: readonly string[]): string {
  const kept = parts.filter(Boolean);
  return kept.length ? `<context>\n${kept.join('\n')}\n</context>\n\n` : '';
}

/** The skills of the folders as the text to put before the first message, or `''` when there is none to tell of. */
export async function skillsContext(folders: readonly SkillFolder[]): Promise<string> {
  return contextBlock([skillsBlock(await skills(folders))]);
}

/**
 * `usercommands.expand`, for a skill: the message that asks the model to use one skill by name, with the person's
 * own words after it. Upstream sends it for `/NAME words`.
 */
export function useSkillMessage(skill: Pick<Skill, 'name' | 'path'>, words = ''): string {
  return `Use the \`${skill.name.toLowerCase()}\` skill: read ${skill.path} first and follow it.\n\n${words.trim()}`.trim();
}
