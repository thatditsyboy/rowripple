import { existsSync, realpathSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Database } from '../../core/result.ts';
import type { Env } from './env-file.ts';
import { isOutside } from './files.ts';

/** `label` is what a person sees: never a password, never a character that can steer a terminal. */
export type Read = { readonly database: Database; readonly label: string } | { readonly refused: string };

const POSTGRES = /^(?:postgres|postgresql|pgsql|psql|postgis)(?:\+\w+)?:\/\/([^/?]*)(?:\/([^?]*))?(?:\?(.*))?$/i;
const SQLITE = /^(?:sqlite3?(?:\+\w+)?|file):([^?]*)/i;
const OTHER = /^(mysql|mariadb|mongodb|sqlserver|mssql|oracle|libsql|prisma\+postgres|prisma|jdbc|redis)\b[\w+]*:/i;
const HOST_NAME = /^[a-z0-9_](?:[a-z0-9_.-]{0,251}[a-z0-9_])?$/i;
const EXAMPLE = 'postgres://USER:PASSWORD@localhost:5432/NAME';

export const LOOPBACK = ['127.0.0.1', '::1'] as const;
const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
export const isLoopback = (ip: string): boolean => net.isIP(ip) !== 0 && !ip.includes('%') && loopback.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');

/**
 * Works out where an address leads and refuses anything that isn't on this computer.
 * `where` starts the sentence of a refusal, such as "The address in .env". Nothing is contacted.
 * `localhost` holds the IP addresses that this computer uses for that name.
 * `isExact` is for an address that a person typed: a path without a scheme then means that very file.
 */
export function readAddress(text: string, where: string, folder: string, env: Env, localhost: readonly string[] = LOOPBACK, isExact = false): Read {
  const address = text.trim();
  const other = OTHER.exec(address);
  if (other) return { refused: `${where} is for ${other[1]!.toLowerCase()}, which RowRipple can't read. It needs a direct Postgres address, such as ${EXAMPLE}.` };
  const sqlite = SQLITE.exec(address);
  if (sqlite) {
    const written = sqlite[1]!;
    // Not every tool decodes %20 in an address. If both spellings are files, the user has to choose.
    try { return sqliteFile([...new Set([decodeURIComponent(written), written])], where, folder); } catch { return sqliteFile([written], where, folder); }
  }
  const parts = uriParts(address) ?? keywordParts(address);
  if (parts) return postgres(parts, where, env, localhost);
  if (!address.includes('://') && !isNetworkPath(address)) {
    const file = path.resolve(folder, address);
    const looksLikePath = /^\.{0,2}\/|\.(?:db3?|sqlite3?)$/i.test(address);
    if (looksLikePath || realFile(file).length > 0) return sqliteFile([address], where, folder, isExact ? [file] : undefined);
  }
  return malformed(where);
}

/** For a file that gives the parts separately. Keys are Postgres names: host, port, user, password, dbname, sslmode. */
export const readParts = (parts: readonly (readonly [string, string])[], where: string, env: Env, localhost: readonly string[] = LOOPBACK): Read =>
  postgres(collect(parts), where, env, localhost);

export const isPostgresAddress = (text: string): boolean => POSTGRES.test(text.trim());

// The text itself is never repeated: in a badly formed address any part can be the password.
const malformed = (where: string): Read => ({
  refused: `${where} is not written in a way RowRipple can read. Write it as ${EXAMPLE}, with special characters percent-encoded (for example %40 for @), or give the path of an existing SQLite file.`,
});

/** Settings by their Postgres name, plus every host mentioned anywhere. */
interface Parts { readonly settings: ReadonlyMap<string, string>; readonly hosts: readonly string[] }

function uriParts(address: string): Parts | undefined {
  const m = POSTGRES.exec(address);
  if (!m) return undefined;
  const [, authority = '', name = '', query = ''] = m;
  const split = authority.lastIndexOf('@');
  const login = authority.slice(0, Math.max(split, 0));
  const user = login.split(':', 1)[0]!;
  const server = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/.exec(authority.slice(split + 1));
  // An unencoded / or ? in a password moves the rest of it into the name or the query.
  if (!server || /[\s/@#=;&]/.test(name) || /[\s@#]/.test(query) || /[\s=;&]/.test(user)) return undefined;
  const given: [string, string][] = [
    ['host', server[1]!.replace(/^\[(.*)\]$/, '$1')], ['port', server[2] ?? ''],
    ['user', user], ['password', login.slice(user.length + 1)], ['dbname', name],
  ];
  for (const pair of query.split('&')) {
    const at = pair.indexOf('=');
    if (at > 0) given.push([pair.slice(0, at), pair.slice(at + 1)]);
  }
  try { return collect(given.map(([key, value]) => [decodeURIComponent(key), decodeURIComponent(value)])); } catch { return undefined; }
}

/** The other form Postgres documents: host=localhost port=5432 dbname=shop */
function keywordParts(address: string): Parts | undefined {
  const pair = /\s*(\w+)\s*=\s*(?:'((?:\\.|[^'\\])*)'|((?:\\.|[^\s'\\])*))(?=\s|$)/y;
  const given: [string, string][] = [];
  while (pair.lastIndex < address.length) {
    const m = pair.exec(address);
    if (!m) return undefined;
    given.push([m[1]!, (m[2] ?? m[3]!).replace(/\\(.)/g, '$1')]);
  }
  return given.some(([key]) => ['host', 'hostaddr', 'dbname', 'service'].includes(key)) ? collect(given) : undefined;
}

function collect(given: readonly (readonly [string, string])[]): Parts {
  const filled = given.filter(([, value]) => value !== '');
  return { settings: new Map(filled), hosts: filled.filter(([key]) => key === 'host' || key === 'hostaddr').map(([, value]) => value) };
}

function postgres({ settings, hosts: named }: Parts, where: string, env: Env, localhost: readonly string[]): Read {
  if (settings.has('service') || (named.length === 0 && env['PGSERVICE'])) {
    return { refused: `${where} takes its server from a Postgres service file, so RowRipple can't tell where it leads. Pass the full address: npx rowripple --db ${EXAMPLE}` };
  }
  // Postgres programs fill gaps from these variables, so the app would too. They are checked the same way.
  const hosts = [...named, ...(named.length === 0 && env['PGHOST'] ? [env['PGHOST']] : []), ...(!settings.has('hostaddr') && env['PGHOSTADDR'] ? [env['PGHOSTADDR']] : [])];
  if (hosts.length === 0) hosts.push('localhost');
  const portText = settings.get('port') ?? (env['PGPORT'] || '5432');
  const user = settings.get('user') ?? (env['PGUSER'] || accountName());
  const database = settings.get('dbname') ?? (env['PGDATABASE'] || user);
  const password = settings.get('password') ?? (env['PGPASSWORD'] || undefined);
  if ([...hosts, portText].some((value) => value.includes(','))) {
    return { refused: `${where} names several servers. Pass the one on this computer: npx rowripple --db ${EXAMPLE}` };
  }
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) return malformed(where);
  // A control character could end a field early and add another setting to the login message.
  if ([...hosts, user, database, password ?? ''].some((value) => /\p{Cc}/u.test(value))) return malformed(where);
  // A login encoded as one piece would otherwise be shown as the user.
  if ([user, database].some((value) => /[:;&=]/.test(value))) return malformed(where);
  for (const host of hosts) {
    const refused = refuseHost(host, where, port, database);
    if (refused) return refused;
  }
  // Postgres programs connect to hostaddr when there is one, whatever the host says.
  const host = settings.get('hostaddr') ?? (env['PGHOSTADDR'] || (settings.get('host') ?? hosts[0]!));
  if (host.toLowerCase() === 'localhost' && !localhost.every(isLoopback)) {
    return { refused: `On this computer the name localhost leads to another computer, so RowRipple didn't connect. Correct localhost in the hosts file, or use 127.0.0.1 in the address.` };
  }
  const socket = host.startsWith('/');
  const place = socket ? `local socket ${host} (port ${port})` : `${host.includes(':') ? `[${host}]` : host}:${port}`;
  return {
    database: {
      kind: 'postgres', hosts: host.toLowerCase() === 'localhost' ? localhost : [host], port, user, database, password: () => password,
      ssl: !socket && wantsEncryption(settings, env) ? { rejectUnauthorized: false } : false,
    },
    label: `${shown(database)} on ${printable(place)}, user ${shown(user)}`,
  };
}

function refuseHost(host: string, where: string, port: number, database: string): Read | undefined {
  if (host.toLowerCase() === 'localhost' || isLoopback(host)) return undefined;
  if (isNetworkPath(host)) {
    return { refused: `${where} uses a socket path that can lead to another computer, so RowRipple didn't connect. Pass a local address: npx rowripple --db ${EXAMPLE}` };
  }
  if (host.startsWith('/')) return undefined;
  // The command is made to be copied into a shell. Postgres allows names of at most 63 characters.
  const name = /^\w[\w.-]{0,62}$/.test(database) && shown(database) === database ? database : 'NAME';
  if (/^(?:0\.0\.0\.0|::)$/.test(host)) {
    return { refused: `${where} uses ${host}, which means every network address of this computer. Use localhost instead: npx rowripple --db postgres://USER:PASSWORD@localhost:${port}/${name}` };
  }
  if (net.isIP(host) === 0 && !HOST_NAME.test(host)) return malformed(where);
  if (net.isIP(host) === 0 && (!host.includes('.') || host.toLowerCase() === 'host.docker.internal')) {
    return { refused: `${where} uses the host name "${shown(host)}", which probably works only inside Docker. From here you need the port that Docker publishes. Run "docker ps" to find it: in 0.0.0.0:5433->${port}/tcp it is 5433. Then run, with your own values for the words in capitals: npx rowripple --db postgres://USER:PASSWORD@localhost:PORT/${name}` };
  }
  return { refused: `${where} leads to ${shown(host)}. RowRipple can't tell that this is your own computer, and it only reads local databases, so it didn't connect. Pass a local one: npx rowripple --db ${EXAMPLE}` };
}

function wantsEncryption(settings: ReadonlyMap<string, string>, env: Env): boolean {
  const mode = settings.get('sslmode') ?? settings.get('ssl') ?? env['PGSSLMODE'] ?? '';
  return /^(?:require|verify-ca|verify-full|no-verify|true|1)$/.test(mode);
}

function accountName(): string {
  try { return os.userInfo().username; } catch { return 'postgres'; } // a container can run without an account
}

function sqliteFile(names: readonly string[], where: string, folder: string, places = names.flatMap((name) => sqlitePlaces(name, folder))): Read {
  if (names.some((name) => name === '' || name === '//' || name.includes(':memory:'))) {
    return { refused: `${where} is for a SQLite database in memory, which only the app itself can see. RowRipple needs one that is saved in a file.` };
  }
  const files = [...new Set(places.flatMap(realFile))];
  if (files.length > 1) return { refused: `${where} fits two SQLite files. Pass the path of the right one: npx rowripple --db ./path/to/file.db` };
  if (files.length === 0 && places.some((place) => existsSync(place))) return { refused: `${where} leads to something that is not a file, such as a folder. Pass the path of the SQLite file itself: npx rowripple --db ./path/to/file.db` };
  if (files.length === 0) return { refused: `${where} is for a SQLite file that isn't there. Start the app once so that it creates the file, or pass its path: npx rowripple --db ./path/to/file.db` };
  const file = files[0]!;
  return { database: { kind: 'sqlite', file }, label: `SQLite file ${printable(isOutside(folder, file) ? file : path.relative(realpathSync(folder), file))}` };
}

/** Tools disagree on what a path is relative to, so each documented meaning is tried. */
function sqlitePlaces(name: string, folder: string): string[] {
  // Prisma up to version 6 starts from the folder of its schema.
  if (!name.startsWith('//')) return isNetworkPath(name) ? [] : [path.resolve(folder, name), path.resolve(folder, 'prisma', name)];
  const rest = name.slice(2);
  // After three slashes SQLAlchemy and Django mean a relative path, Bun and others an absolute one.
  const places = rest.startsWith('/') ? [rest.slice(1), rest.replace(/^\/+/, '/')] : [rest];
  return places.filter((place) => !isNetworkPath(place)).map((place) => path.resolve(folder, place));
}

/** Where a file really is, so that a link can't hide what will be read. Empty if there is no such file. */
function realFile(file: string): string[] {
  try { return statSync(file).isFile() ? [realpathSync(file)] : []; } catch { return []; }
}

/**
 * On Windows such a path can be on another computer, and even looking at it would contact that
 * computer. Judged by the text alone, on every system. No ordinary local path is written this way.
 */
export const isNetworkPath = (text: string): boolean => /^[\\/]{2}|^[\\/]\?/.test(text) || (text.startsWith('/') && text.includes('\\'));

const TOKEN_START = /^(?:gh[a-z]_|github_pat_|glpat-|sk[-_]|pk_|rk_|xox|npm_|hf_|AKIA|ASIA|AIza|eyJ)/;

/** A user, host or database name, shortened if it looks like a token or an access key. */
function shown(text: string): string {
  // Long random pieces switch between letters and digits often. Names such as shop2024 don't.
  const random = text.split(/[^a-z0-9]+/i).some((piece) => piece.length >= 16 && (piece.match(/[a-z](?=\d)|\d(?=[a-z])/gi) ?? []).length >= 3);
  return TOKEN_START.test(text) || random ? `${printable(text.slice(0, 4))}... (shortened)` : printable(text);
}

/** Control, invisible and direction-changing characters could rewrite what a person reads and agrees to. */
export function printable(text: string): string {
  const clean = text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?');
  return clean.length > 100 ? `${clean.slice(0, 100)}...` : clean;
}
