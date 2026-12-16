/** The transcript file of one conversation: where it is, how it is read and how it is written. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Upstream's name, so the prompt and the notes name the same file. */
export const TRANSCRIPT_FILE = 'transcript.json';

/** `sessions/<conversation>/transcript.json`: every conversation of a session has its own. */
export function nativeFilePath(root: string, conversationId: number): string {
  if (!Number.isSafeInteger(conversationId) || conversationId < 1) throw new Error('Invalid native conversation ID');
  return join(root, 'sessions', String(conversationId), TRANSCRIPT_FILE);
}

export function byteHash(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/**
 * What to do when the transcript file is a link. `follow` reads what it points to, as upstream's plain read does.
 * `refuse` is for a host whose model runs its shell with fewer rights than the host itself (a sandbox, a container,
 * another user): there a link could name a file the shell cannot read and the host can, and following it would send
 * that file to the model as its context. A refused link is a file that could not be loaded, and the next write
 * puts a real file in its place.
 */
export type TranscriptLinks = 'follow' | 'refuse';

/** The file's bytes, or nothing when there is no file. Anything else that keeps it from being read throws. */
export async function readNativeFile(path: string, links: TranscriptLinks = 'follow'): Promise<Buffer | undefined> {
  try {
    if (links === 'follow') return await readFile(path);
    // The check and the read are of one open file, so the name cannot be swapped between them.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error('it is not a regular file');
      return await file.readFile();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    if (hasCode(error, 'ELOOP') || hasCode(error, 'EMLINK')) throw new Error('it is a link, and a link is not followed here');
    throw error;
  }
}

/**
 * Put `text` at `path` in one step: a reader sees the old file or the new one, never a part of
 * one. Whatever was there is replaced, as upstream's save replaces it. A process killed in
 * between leaves a `.tmp` file nothing reads.
 */
export async function writeNativeFile(
  path: string,
  text: string,
  checkpoint?: (point: 'before-rename' | 'after-rename') => void,
): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.transcript-${randomUUID()}.tmp`);
  const file = await open(tmp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    checkpoint?.('before-rename');
    await rename(tmp, path);
    checkpoint?.('after-rename');
  } finally {
    await unlink(tmp).catch((error) => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
  }
}
