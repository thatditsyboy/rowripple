import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Long enough for a slow browser to start. */
const KEEP_FILE = 60_000;

/**
 * Opens an address that holds a secret. Every user of a computer can see the arguments of all programs, so the
 * browser is given a file that only this user can read and that leads on to the address.
 * Does nothing unless a person sits at the terminal. The address is printed too, so a failure is no problem.
 * Returns a function that removes the file. It is removed after a minute in any case.
 */
export function openBrowser(address: string): () => void {
  if (!process.stdout.isTTY) return () => {};
  let folder: string;
  // Only its owner can enter a folder made this way, on every system that knows owners.
  try { folder = mkdtempSync(path.join(os.tmpdir(), 'rowripple-')); } catch { return () => {}; }
  const remove = (): void => rmSync(folder, { recursive: true, force: true });
  const file = path.join(folder, 'open.html');
  const target = address.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  try {
    writeFileSync(file, `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><title>RowRipple</title><a href="${target}">Open RowRipple</a>\n`, { mode: 0o600 });
  } catch { remove(); return () => {}; }
  const [command, ...args] = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['cmd', '/c', 'start', ''] : ['xdg-open'];
  // Some failures are thrown at once and others are told later, such as when a rule of the system forbids it.
  try { spawn(command!, [...args, file], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { remove(); return () => {}; }
  setTimeout(remove, KEEP_FILE).unref();
  return remove;
}
