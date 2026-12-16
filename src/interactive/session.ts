import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { creationConfig, interactiveFlags, parseFlags } from '../cli-options.js';
import { NativeHost, ROOT_CONVERSATION_ID, type NativeHostConfig } from '../index.js';
import { formatCost } from '../usage.js';
import type { Screen } from './types.js';
import { parseSlash, type CommandName } from './slash.js';

type Bookmark = { dir: string; id: number; name: string; time: number };
function home() {
  return resolve(process.env.PI_FREEHAND_HOME || join(homedir(), '.pi-freehand'));
}
function fresh() {
  return join(home(), 'sessions', randomUUID());
}
function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}
// A bookmark describes a UI selection, not a second store of conversation state.
// A separate atomic file per branch lets independent sessions coexist.
export class Sessions {
  private name = '';
  private constructor(
    public host: NativeHost,
    public id: number,
    public model: string,
  ) {}
  get dir() {
    return this.host.directory;
  }
  get workspace() {
    return this.host.config.workspace;
  }
  checkAccess() {
    return this.host.checkAccess(this.id);
  }
  get contextFile() {
    return this.host.contextFile(this.id);
  }
  private get index() {
    return join(home(), 'bookmarks', digest(this.workspace));
  }
  private get bookmark() {
    return join(this.index, `${digest(this.dir)}-${this.id}.json`);
  }

  static async open(args: string[]) {
    const parsed = parseFlags(args, interactiveFlags);
    const v = parsed.values;
    const dir = resolve(v.session ?? fresh());
    if (NativeHost.exists(dir)) {
      if (Object.keys(v).some((k) => !['session', 'conversation', 'workspace'].includes(k)))
        throw new Error('Creation flags cannot override an existing session. Use /model to switch models.');
      const id = Number(v.conversation ?? ROOT_CONVERSATION_ID);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error('Expected positive conversation ID');
      return this.connect(dir, id, undefined, v.workspace);
    }
    if (v.conversation !== undefined) throw new Error('--conversation requires an existing session');
    return this.connect(dir, ROOT_CONVERSATION_ID, creationConfig(parsed, 'interactive'));
  }
  private static async connect(path: string, id: number, create?: NativeHostConfig, workspace?: string) {
    const host = await NativeHost.open(path, {
      ...(create ? { create } : {}),
      ...(workspace !== undefined ? { expectedWorkspace: workspace } : {}),
    });
    try {
      const session = new Sessions(host, id, host.config.model);
      await session.select(id);
      return session;
    } catch (error) {
      await host.close();
      throw error;
    }
  }
  close() {
    return this.host.close();
  }
  private async save(name: string) {
    await mkdir(this.index, { recursive: true, mode: 0o700 });
    const data: Bookmark = { dir: this.dir, id: this.id, name, time: Date.now() };
    const tmp = this.bookmark + '.' + randomUUID();
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    await rename(tmp, this.bookmark);
    this.name = name;
  }
  private async select(id: number) {
    const { model } = await this.host.settings(id);
    const old = this.id;
    this.id = id;
    try {
      let name = '';
      if (existsSync(this.bookmark)) name = JSON.parse(await readFile(this.bookmark, 'utf8')).name;
      await this.save(name || `${this.dir.split('/').at(-1)} #${id}`);
      this.model = model;
    } catch (e) {
      this.id = old;
      throw e;
    }
  }
  private async switchTo(item?: Bookmark) {
    if (item?.dir === this.dir) await this.select(item.id);
    else {
      // Acquire and validate the replacement before releasing the current writer lease.
      const next = item
        ? await Sessions.connect(item.dir, item.id, undefined, this.workspace)
        : await Sessions.connect(fresh(), ROOT_CONVERSATION_ID, { ...this.host.config, model: this.model });
      const previous = this.host;
      Object.assign(this, next);
      await previous.close();
    }
    return this.status();
  }
  private status() {
    return `${this.name} · ${this.model}\nWorkspace: ${this.workspace}\nSession: ${this.dir} · conversation ${this.id}`;
  }
  private async resume(pick: Screen['pick']) {
    const items: Bookmark[] = [];
    for (const file of await readdir(this.index)) {
      if (!file.endsWith('.json')) continue;
      try {
        const item: Bookmark = JSON.parse(await readFile(join(this.index, file), 'utf8'));
        if (NativeHost.exists(item.dir) && Number.isSafeInteger(item.id) && typeof item.name === 'string')
          items.push(item);
      } catch {
        /* a stale bookmark does not invalidate the others */
      }
    }
    items.sort((a, b) => b.time - a.time);
    const labels = items.map((item, i) => `${i + 1}. ${item.name} · ${item.dir} #${item.id}`);
    const choice = await pick('Resume in this workspace', labels);
    const selected = choice && items[labels.indexOf(choice)];
    return selected ? this.switchTo(selected) : '';
  }
  private async fork(rewind: boolean, pick: Screen['pick']) {
    const { entries } = await this.host.transcript(this.id);
    let at = entries.at(-1)?.id;
    if (rewind) {
      const choices = entries.flatMap((entry, i) =>
        entry.kind === 'pi.user'
          ? [
              {
                at: entries[i - 1]?.id,
                label: `${entry.id} · ${JSON.stringify(entry.model?.[0]?.content ?? '').slice(0, 100)}`,
              },
            ]
          : [],
      );
      if (!choices.length) return 'No messages to rewind';
      const choice = await pick(
        'Fork before message (files unchanged)',
        choices.map((c) => c.label),
      );
      const target = choices.find((c) => c.label === choice);
      if (!target) return '';
      at = target.at;
    }
    if (at === undefined) return this.switchTo();
    const branch = await this.host.fork(this.id, at);
    await this.select(branch.conversationId);
    return `Forked at entry ${at} (files unchanged)\n${this.status()}`;
  }
  async command(line: string, pick: Screen['pick']): Promise<string | undefined> {
    const parsed = parseSlash(line);
    if (parsed?.cmd.scope === 'session') return this.runCommand(parsed.cmd.name, parsed.arg, pick);
  }
  async runCommand(
    name: CommandName<'session'>,
    arg: string,
    pick: Screen['pick'],
    editContext?: () => Promise<string>,
  ) {
    const handlers: Record<CommandName<'session'>, () => string | Promise<string>> = {
      '/new': () => this.switchTo(),
      '/rename': async () => {
        if (!arg) throw new Error('Usage: /rename NAME');
        await this.save(arg);
        return this.status();
      },
      '/resume': () => this.resume(pick),
      '/fork': () => this.fork(false, pick),
      '/rewind': () => this.fork(true, pick),
      '/status': () => this.status(),
      '/model': async () => {
        const model = arg || (await pick('Choose model', this.host.listModels()));
        if (!model) return '';
        await this.host.configure(this.id, { model });
        this.model = model;
        return `Model: ${model}`;
      },
      '/context': async () => {
        if (arg === 'edit' && editContext) return editContext();
        const { messages } = await this.host.context(this.id);
        return `Effective context · ${messages.length} messages\nEditable export after first turn: ${this.contextFile}\n${messages.map((m) => `${m.role}: ${JSON.stringify(m.content).slice(0, 400)}`).join('\n')}`;
      },
      '/usage': async () => {
        const usage = await this.host.usage(this.id);
        return `Branch assistant usage: ${usage?.totalTokens ?? 0} tokens · ${usage ? formatCost(usage) : 'no metered turns'}`;
      },
      '/compact': async () => JSON.stringify(await this.host.compact(this.id, arg || undefined)),
    };
    return handlers[name]();
  }
}
