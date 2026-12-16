import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { byteHash, nativeFilePath, readNativeFile, writeNativeFile } from '../src/freehand/native-export-file.js';

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function root() {
  const dir = await mkdtemp(join(tmpdir(), 'native-file-'));
  made.push(dir);
  return dir;
}

it('names one transcript.json for each conversation of a session', async () => {
  expect(nativeFilePath('/s', 7)).toBe('/s/sessions/7/transcript.json');
  expect(() => nativeFilePath('/s', 0)).toThrow(/Invalid native conversation ID/);
});

it('reads nothing where there is no file, and writes the folders a file needs', async () => {
  const path = nativeFilePath(await root(), 1);
  expect(await readNativeFile(path)).toBeUndefined();
  await writeNativeFile(path, 'one');
  expect((await readNativeFile(path))?.toString()).toBe('one');
  expect(byteHash(await readFile(path))).toBe(byteHash('one'));
});

it('replaces whatever is there in one step and leaves no temporary file', async () => {
  const path = nativeFilePath(await root(), 1);
  await writeNativeFile(path, 'one');
  await writeFile(path, 'what the model wrote');
  const seen: string[] = [];
  await writeNativeFile(path, 'two', (point) => seen.push(point));
  expect(seen).toEqual(['before-rename', 'after-rename']);
  expect(await readFile(path, 'utf8')).toBe('two');
  expect(await readdir(dirname(path))).toEqual(['transcript.json']);
});

it('keeps the old file when the process stops before the rename', async () => {
  const path = nativeFilePath(await root(), 1);
  await writeNativeFile(path, 'one');
  await expect(
    writeNativeFile(path, 'two', (point) => {
      if (point === 'before-rename') throw new Error('stopped');
    }),
  ).rejects.toThrow('stopped');
  expect(await readFile(path, 'utf8')).toBe('one');
  expect(await readdir(dirname(path))).toEqual(['transcript.json']);
});

it('follows a link as upstream does, and refuses one for a host that asks', async () => {
  const dir = await root();
  const path = nativeFilePath(dir, 1);
  const other = nativeFilePath(dir, 2);
  await writeNativeFile(other, 'what another conversation holds');
  await writeNativeFile(path, 'one');
  await rm(path);
  await symlink(other, path);
  // Upstream reads the file by its name, whatever the name is.
  expect((await readNativeFile(path))?.toString()).toBe('what another conversation holds');
  // A host whose model has fewer rights than it has does not read through the link.
  await expect(readNativeFile(path, 'refuse')).rejects.toThrow('it is a link, and a link is not followed here');
  // The next write puts a real file there, and the file the link named is as it was.
  await writeNativeFile(path, 'two');
  expect((await readNativeFile(path, 'refuse'))?.toString()).toBe('two');
  expect(await readFile(other, 'utf8')).toBe('what another conversation holds');
  // Nothing there is still nothing, and a folder under the name is not a transcript.
  await rm(path);
  expect(await readNativeFile(path, 'refuse')).toBeUndefined();
  await mkdir(path);
  await expect(readNativeFile(path, 'refuse')).rejects.toThrow('it is not a regular file');
});
