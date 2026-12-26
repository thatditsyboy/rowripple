/**
 * Old versions of Node must be able to read this file and `main.ts`, or they stop with an error that
 * nobody understands. So neither may import a Node module here or use a feature newer than 2018.
 */

/** What to tell somebody whose Node is too old, or null if it isn't. Node 22 got what we need in 22.16. */
export function nodeProblem(version: string): string | null {
  const parts = version.split('.').map(Number);
  const major = parts[0] || 0;
  if (major >= 24 || (major === 22 && (parts[1] || 0) >= 16)) return null;
  return 'RowRipple needs Node 24 or newer, or Node 22 from 22.16 on. This is Node ' + version + '. Install a newer one from https://nodejs.org, then try again.';
}

/** The sentence for a download that was cut off, or null for any other error. `file` is the program that runs. */
export function downloadProblem(error: unknown, file: string): string | null {
  const code = error && (error as { code?: unknown }).code;
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return null;
  // npx keeps each download in a folder of its own and uses it again, also when it is incomplete.
  const cache = /^(.*[\\/]_npx[\\/][0-9a-f]+)[\\/]/.exec(file);
  return 'Part of RowRipple is missing, probably because its download was cut off. ' + (cache
    ? 'Delete this folder, then start it again: ' + cache[1]
    : 'Install it again.');
}
