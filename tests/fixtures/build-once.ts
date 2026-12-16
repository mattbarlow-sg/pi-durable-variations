import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';

/**
 * Tests that start the shipped programs read `dist`. Build it once, from nothing, before any
 * test file runs: a build inside a test file rewrote the output while another file was
 * starting a program from it, and an output left by an older source tree could pass for the
 * new one.
 */
export default function setup(): void {
  rmSync('dist', { recursive: true, force: true });
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
}
