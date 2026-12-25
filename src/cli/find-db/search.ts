import type { Database } from '../../core/result.ts';
import { isPostgresAddress, printable, readAddress, readParts, type Read } from './address.ts';
import { parseEnvFile, valueOf, type Env, type EnvFile } from './env-file.ts';
import { envFiles } from './files.ts';
import { partsIn } from './parts.ts';

const NAME = 'DATABASE_URL';
/** Words in a variable or folder name that mark a copy of the main database, or a second way to it. */
const COPY = new Set(['test', 'tests', 'testing', 'e2e', 'ci', 'shadow', 'replica', 'replicas', 'read', 'reader', 'readonly', 'ro', 'slave', 'secondary', 'standby', 'backup']);

export interface Candidate { readonly source: string; readonly label: string; readonly database: Database }
export interface Found {
  /** Best first. Copies are here only if there is nothing else. */
  readonly candidates: readonly Candidate[];
  /** Test, shadow and replica databases that were left out. */
  readonly copies: number;
  /** One sentence for each address that would have come before the best candidate, but can't be used. */
  readonly refused: readonly string[];
  /** Settings and files that may matter if there is no candidate. */
  readonly unclear: readonly string[];
}

interface Seen { readonly source: string; readonly rank: number; readonly read: Read }

/** Looks in DATABASE_URL and the .env files of a project. Asks nothing and connects to nothing. */
export function search(folder: string, env: Env, localhost?: readonly string[]): Found {
  const seen: Seen[] = [];
  const unclear: string[] = [];
  if (env[NAME]?.trim()) seen.push({ source: NAME, rank: 0, read: readAddress(env[NAME], `The address in ${NAME}`, folder, env, localhost) });

  const { files, leftOut } = envFiles(folder);
  for (const { name, folder: place, text } of files) {
    const file = parseEnvFile(text);
    const settings = { ...settingsIn(file, env), ...env };
    const shown = printable(name);
    let hasMain = false;
    for (const key of file.keys()) {
      const main = key === NAME;
      const value = valueOf(key, file, env);
      const source = main ? shown : `${shown}, ${printable(key)}`;
      const rank = rankOf(main ? 0 : 1, `${name}_${main ? '' : key}`);
      if (value === undefined ? main || isPostgresAddress(file.get(key)!.text) : false) {
        seen.push({ source, rank, read: { refused: `The address in ${source} depends on a command or on a variable without a value. RowRipple never runs commands from a file. Pass the address with --db instead.` } });
      } else if (value && (main ? value.trim() : isPostgresAddress(value))) {
        seen.push({ source, rank, read: readAddress(value, `The address in ${source}`, place, settings, localhost) });
      } else continue;
      hasMain ||= main;
    }
    // Next to DATABASE_URL, separate parts only repeat it or set up a container.
    if (hasMain) continue;
    for (const { prefix, parts, missing } of partsIn(file, env)) {
      const source = `${shown}, ${printable(prefix)}*`;
      if (missing.length > 0) unclear.push(`The database settings in ${source} are not complete. Missing: ${missing.join(', ')}.`);
      else seen.push({ source, rank: rankOf(1, `${name}_${prefix}`), read: readParts(parts, `The address built from ${source}`, settings, localhost) });
    }
  }
  for (const { name, reason } of leftOut) unclear.push(`${printable(name)} ${reason}.`);
  return { ...choose(seen), unclear };
}

/** DATABASE_URL before other names, and every copy after those. */
const rankOf = (name: number, words: string): number =>
  (words.toLowerCase().split(/[^a-z0-9]+/).some((word) => COPY.has(word)) ? 10 : 0) + name;

function choose(seen: readonly Seen[]): Omit<Found, 'unclear'> {
  const candidates: Candidate[] = [];
  const refused: string[] = [];
  const known = new Set<string>();
  let copies = 0;
  let hasMain = false;
  // Equal ranks keep the order of the files, in which the main folder comes first.
  for (const { source, rank, read } of [...seen].sort((a, b) => a.rank - b.rank)) {
    if ('refused' in read) {
      // The app may be using this one, so it is mentioned before a lesser candidate is offered.
      if (candidates.length === 0) refused.push(read.refused);
      continue;
    }
    // The password is not part of this. For the same database the best source counts.
    const id = JSON.stringify(read.database);
    if (known.has(id)) continue;
    known.add(id);
    hasMain ||= rank < 10;
    if (rank >= 10 && hasMain) copies++;
    else candidates.push({ source, ...read });
  }
  return { candidates, copies, refused };
}

/** The app loads the whole file, so PGHOST and the like in it count as well. */
const settingsIn = (file: EnvFile, env: Env): Env =>
  Object.fromEntries([...file.keys()].filter((name) => name.startsWith('PG')).map((name) => [name, valueOf(name, file, env)]));
