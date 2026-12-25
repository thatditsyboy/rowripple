import type { DatabaseSync } from 'node:sqlite';

type Sqlite = typeof import('node:sqlite');
export type { DatabaseSync };

let loaded: Sqlite | undefined;

/** Loads Node's own SQLite only when it is needed, so that nobody else sees its warning. */
export function sqlite(): Sqlite {
  return (loaded ??= load());
}

function load(): Sqlite {
  const emitWarning = process.emitWarning;
  // Loading is synchronous, so this is in place for that moment only, and every other warning still passes.
  process.emitWarning = ((warning: string | Error, ...rest: []) => {
    if (!String(warning).includes('SQLite is an experimental feature')) emitWarning.call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  let found: Sqlite | undefined;
  try { found = process.getBuiltinModule('node:sqlite'); } finally { process.emitWarning = emitWarning; }
  // Older versions can't open a file without risking new files beside it.
  if (!found || !('setReturnArrays' in found.StatementSync.prototype)) {
    throw new Error(`Reading a SQLite file needs Node 22.16 or newer, or 24 or newer. This is Node ${process.versions.node}.`);
  }
  return found;
}

/** SQLite's own error number without its details, or undefined for any other error. */
export function errorCode(e: unknown): number | undefined {
  const code = (e as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' ? code & 0xff : undefined;
}

export const BUSY = 5;
export const NO_MEMORY = 7;
export const READ_ONLY = 8;
export const DISK = 10;
export const CANNOT_OPEN = 14;
export const PROTOCOL = 15;
export const NOT_A_DATABASE = 26;
