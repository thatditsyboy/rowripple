import type { EnvFile, Values } from './env-file.ts';

/**
 * Finds databases that a file describes in separate variables under one prefix, such as DB_HOST and
 * DB_USERNAME. The words come from the documentation of Postgres itself (PGHOST), its Docker image
 * (POSTGRES_USER, POSTGRES_DB), Laravel (DB_CONNECTION, DB_DATABASE) and Strapi (DATABASE_CLIENT).
 */
export interface Group {
  readonly prefix: string;
  readonly parts: readonly (readonly [string, string])[];
  /** What a person has to add before this can be used. Empty if nothing. */
  readonly missing: readonly string[];
}

const WORDS: Readonly<Record<string, readonly string[]>> = {
  host: ['HOST', 'HOSTNAME', 'SERVER'],
  port: ['PORT'],
  user: ['USER', 'USERNAME'],
  password: ['PASSWORD', 'PASS'],
  dbname: ['DB', 'DATABASE', 'NAME', 'DBNAME', 'DB_NAME', 'DATABASE_NAME'],
  sslmode: ['SSLMODE', 'SSL_MODE'],
};
const PREFIX = '(?:[A-Z0-9]+_)*(?:POSTGRES|POSTGRESQL|POSTGRESDB|PG|DB|DATABASE)_|PG';
const ONE_PART = new RegExp(`^(?:${PREFIX})(?=[A-Z])`);
const KIND = new RegExp(`^(${PREFIX})(?:CONNECTION|CLIENT|TYPE|ENGINE|DIALECT|DRIVER|ADAPTER|PROVIDER)$`);
const POSTGRES_PREFIX = /(?:^|_)(?:POSTGRES|POSTGRESQL|POSTGRESDB|PG)_?$/;
const POSTGRES_KIND = /postgres|postgis|pgsql|psycopg|^pg$/i;

export function partsIn(file: EnvFile, valueOf: Values): Group[] {
  const names = [...file.keys()];
  /** Whether everything said about the kind of database under a prefix means Postgres. */
  const kinds = new Map<string, boolean>();
  for (const name of names) {
    const prefix = KIND.exec(name)?.[1];
    const value = prefix === undefined ? undefined : valueOf(name)?.trim();
    if (prefix !== undefined && value) kinds.set(prefix, POSTGRES_KIND.test(value) && kinds.get(prefix) !== false);
  }
  const every = [...kinds.values()];
  const all = every.length > 0 ? every.every(Boolean) : undefined;
  return [...new Set(names.flatMap(prefixesOf))].flatMap((prefix) => {
    // DB_TYPE also speaks for DB_POSTGRESDB_HOST. Without such a line, any other in the file counts.
    const own = startsOf(prefix).flatMap((start) => kinds.get(start) ?? []);
    const saysPostgres = own.length > 0 ? own.every(Boolean) : all;
    if (saysPostgres === false) return [];
    return group(prefix, saysPostgres === true || POSTGRES_PREFIX.test(prefix), file, valueOf);
  });
}

/** For DB_POSTGRESDB_: DB_ and DB_POSTGRESDB_. */
const startsOf = (prefix: string): string[] =>
  [...prefix.matchAll(/_|[^_]$/g)].map((end) => prefix.slice(0, end.index + 1));

/** POSTGRES_DB_HOST can belong to POSTGRES_ or to POSTGRES_DB_. The other variables decide. */
function prefixesOf(name: string): string[] {
  if (!ONE_PART.test(name)) return [];
  const whole = new RegExp(`^(?:${PREFIX})$`);
  return Object.values(WORDS).flat().filter((word) => name.endsWith(word)).map((word) => name.slice(0, -word.length)).filter((prefix) => whole.test(prefix));
}

function group(prefix: string, isPostgres: boolean, file: EnvFile, valueOf: Values): Group[] {
  const parts: [string, string][] = [];
  for (const [part, words] of Object.entries(WORDS)) {
    for (const word of words) {
      const value = file.has(prefix + word) ? valueOf(prefix + word)?.trim() : undefined;
      if (value) { parts.push([part, value]); break; }
    }
  }
  const has = (part: string): boolean => parts.some(([name]) => name === part);
  // One lone variable, such as DB_HOST, says too little to mention.
  if (['host', 'user', 'dbname'].filter(has).length < 2) return [];
  const port = Number(parts.find(([name]) => name === 'port')?.[1]);
  if (!isPostgres && [1433, 1521, 3306, 27017].includes(port)) return []; // the usual ports of other databases
  const missing = [
    ...(has('host') ? [] : ['host']),
    // Postgres documents defaults for these two, but only for its own PG names.
    ...(has('user') || prefix === 'PG' ? [] : ['user']),
    ...(has('dbname') || prefix === 'PG' ? [] : ['database name']),
    // 5432 is the documented port of Postgres. Nothing here says that it is Postgres.
    ...(has('port') || isPostgres ? [] : ['port']),
  ];
  return [{ prefix, parts, missing }];
}
