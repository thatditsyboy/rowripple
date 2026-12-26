import type { Database } from '../../core/result.ts';
import { isPostgresAddress, printable, readAddress, readParts, type Read } from './address.ts';
import { parseEnvFile, valuesOf, type Env } from './env-file.ts';
import { envFiles, isOutside } from './files.ts';
import { partsIn } from './parts.ts';

const NAME = 'DATABASE_URL';
/** Words in a variable or folder name that mark a copy of the main database, or a second way to it. */
const COPY = new Set(['test', 'tests', 'testing', 'e2e', 'ci', 'shadow', 'replica', 'replicas', 'read', 'reader', 'readonly', 'ro', 'slave', 'secondary', 'standby', 'backup']);

export interface Candidate {
  readonly source: string; readonly label: string; readonly database: Database;
  /** One sentence if this is probably not what the app uses. Then a person has to say yes in so many words. */
  readonly doubt?: string;
}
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

interface Seen { readonly source: string; readonly rank: number; readonly read: Read; /** A whole file that could not be read. */ readonly isFile?: true }

/** Looks in DATABASE_URL and the .env files of a project. Asks nothing and connects to nothing. */
export function search(folder: string, env: Env, localhost?: readonly string[]): Found {
  const seen: Seen[] = [];
  const unclear: string[] = [];
  if (env[NAME]?.trim()) seen.push({ source: NAME, rank: 0, read: readAddress(env[NAME], `The address in ${NAME}`, folder, env, localhost) });

  const { files, tooManyFolders } = envFiles(folder);
  for (const found of files) {
    const shown = printable(found.name);
    if ('reason' in found) {
      seen.push({ source: shown, rank: rankOf(0, found.name), read: { refused: `${shown} ${found.reason}.` }, isFile: true });
      continue;
    }
    const { name, folder: place } = found;
    const file = parseEnvFile(found.text);
    const valueOf = valuesOf(file, env);
    // The app loads the whole file, so PGHOST and the like in it count as well.
    const settings = { ...Object.fromEntries([...file.keys()].filter((key) => key.startsWith('PG')).map((key) => [key, valueOf(key)])), ...env };
    let hasMain = false;
    for (const key of file.keys()) {
      const main = key === NAME;
      const value = valueOf(key);
      const source = main ? shown : `${shown}, ${printable(key)}`;
      const rank = rankOf(main ? 0 : 1, `${name}_${main ? '' : key}`);
      if (value === undefined ? main || isPostgresAddress(file.get(key)!.text) : false) {
        seen.push({ source, rank, read: { refused: `The address in ${source} depends on a command or on a variable without a value, or it is too long. RowRipple never runs commands from a file. Pass the address with --db instead.` } });
      } else if (value && (main ? value.trim() : isPostgresAddress(value))) {
        seen.push({ source, rank, read: readAddress(value, `The address in ${source}`, place, settings, localhost) });
      } else continue;
      hasMain ||= main;
    }
    // Next to DATABASE_URL, separate parts only repeat it or set up a container.
    if (hasMain) continue;
    for (const { prefix, parts, missing } of partsIn(file, valueOf)) {
      const source = `${shown}, ${printable(prefix)}*`;
      if (missing.length > 0) unclear.push(`The database settings in ${source} are not complete. Missing: ${missing.join(', ')}.`);
      else seen.push({ source, rank: rankOf(1, `${name}_${prefix}`), read: readParts(parts, `The address built from ${source}`, settings, localhost) });
    }
  }
  if (tooManyFolders) unclear.push(tooManyFolders);
  return choose(seen, unclear, folder);
}

/** DATABASE_URL before other names, and every copy after those. */
const rankOf = (name: number, words: string): number =>
  (words.toLowerCase().split(/[^a-z0-9]+/).some((word) => COPY.has(word)) ? 10 : 0) + name;

function choose(seen: readonly Seen[], unclear: readonly string[], folder: string): Found {
  const candidates: Candidate[] = [];
  const refused: Seen[] = [];
  /** Also those after the first candidate. */
  const allRefused: Seen[] = [];
  const known = new Set<string>();
  let copies = 0;
  let hasMain = false;
  // Equal ranks keep the order of the files, in which the main folder comes first.
  for (const one of [...seen].sort((a, b) => a.rank - b.rank)) {
    const { source, rank, read } = one;
    if ('refused' in read) {
      // The app may be using this one, so it is mentioned before a lesser candidate is offered.
      allRefused.push(one);
      if (candidates.length === 0) refused.push(one);
      continue;
    }
    // The password is not part of this. For the same database the best source counts.
    const id = JSON.stringify(read.database);
    if (known.has(id)) continue;
    known.add(id);
    hasMain ||= rank < 10;
    if (rank >= 10 && hasMain) copies++;
    else {
      const doubt = doubtAbout(read.database, source, rank, allRefused.find((r) => placeOf(r.source) === placeOf(source)), folder);
      candidates.push({ source, ...read, ...(doubt === undefined ? {} : { doubt }) });
    }
  }
  const sentences = (some: readonly Seen[]): string[] => some.map(({ read }) => ('refused' in read ? read.refused : ''));
  if (candidates.length > 0) return { candidates, copies, refused: sentences(refused), unclear };
  // A file that can't be read is no reason to stop: the user may still paste an address.
  return { candidates, copies, refused: sentences(refused.filter((one) => !one.isFile)), unclear: [...sentences(refused.filter((one) => one.isFile)), ...unclear] };
}

/** The folder in a source such as "apps/web/.env, SHADOW_URL". A variable belongs to the folder RowRipple was started in. */
const placeOf = (source: string): string => source.split(', ')[0]!.split('/').slice(0, -1).join('/');

/** `before`: an address from the same folder that comes first there, but can't be used. */
function doubtAbout(database: Database, source: string, rank: number, before: Seen | undefined, folder: string): string | undefined {
  if (rank >= 10) return `The name in "${source}" marks a test, shadow or replica copy, so this is probably not the app's main database.`;
  // Another app of the same repository has its own files, and the sentence about the unusable address stands above.
  if (before) return `${before.source} comes first for the app but can't be used, so this is probably not the app's main database.`;
  if (database.kind === 'sqlite' && isOutside(folder, database.file)) return 'This file is outside the folder you started RowRipple in, so it may not belong to this app.';
  return undefined;
}
