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
