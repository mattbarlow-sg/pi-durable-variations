import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { completeSlash, slashHelp } from './slash.js';

export const help = `${slashHelp}
Shell          !command (share output)  !!command (local only)
Editor         @ files  ·  Ctrl-O tool details  ·  Esc interrupt
Keys           Ctrl-R history  ·  Ctrl-F search  ·  Alt-P model  ·  Ctrl-D quit
               Ctrl-J newline  ·  Ctrl-G editor  ·  Esc Esc clear or rewind
               PgUp/PgDn scroll  ·  End latest  ·  Alt-↑/↓ messages
Queue          Enter while running queues a turn; ↑ on empty takes it back`;
export function complete(workspace: string, word: string): string[] {
  if (word.startsWith('/')) return completeSlash(word);
  if (!word.startsWith('@')) return [];
  const slash = word.lastIndexOf('/') + 1;
  const prefix = word.slice(1, slash);
  if (prefix.startsWith('/') || prefix.split('/').includes('..')) return [];
  try {
    return readdirSync(join(workspace, prefix), { withFileTypes: true })
      .filter((e) => !e.isSymbolicLink() && !/[\x00-\x1f\x7f]/.test(e.name) && e.name !== '.git')
      .map((e) => '@' + prefix + e.name + (e.isDirectory() ? '/' : ''))
      .filter((s) => s.startsWith(word))
      .sort()
      .slice(0, 100);
  } catch {
    return [];
  }
}

// User-issued commands run in their own process group. Never inherit the raw terminal.
export function shell(cwd: string, command: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '',
      truncated = false;
    const append = (chunk: string) => {
      output += chunk;
      if (output.length > 64000) {
        truncated = true;
        output = output.slice(-64000);
      }
    };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', append);
    const cancel = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    child.on('error', reject);
    child.on('close', (code, sig) => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) reject(new Error('Command interrupted'));
      else
        resolve(`[${sig ?? `exit ${code}`}]${truncated ? ' (last 64000 characters)' : ''}\n${output.trimEnd()}`);
    });
  });
}
