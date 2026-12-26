import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { closeSync, openSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import tty from 'node:tty';
import { parseArgs } from 'node:util';
import { NoRoom, type Database, type Reader } from '../core/result.ts';
import { resultJson, type RunResult } from '../outputs/json/index.ts';
import { resultText } from '../outputs/terminal/index.ts';
import { openPostgres } from '../readers/postgres/index.ts';
import { openSqlite } from '../readers/sqlite/index.ts';
import { newRows, trusted } from '../session/action.ts';
import { mustExist, tablesCalled } from '../session/named.ts';
import { readWithRoom } from '../session/room.ts';
import { printable } from './find-db/address.ts';
import { chooseDatabase } from './find-db/index.ts';
import { sentenceFor, whyNotStarted } from './messages/errors.ts';
import { RUN_HELP } from './messages/help.ts';
import { optionProblem } from './options.ts';
import { letGoWhenPaused } from './stop.ts';
import { startOfScript } from './windows.ts';

/** RowRipple itself failed. 70 is "internal software error" in the old sysexits list, and rare elsewhere. */
export const OUR_FAILURE = 70;
const NOT_FOUND = 127;
const CANNOT_START = 126;
const LONGEST_WAIT = 3600;

/** Replaced in tests. */
export interface Tools { choose(db: string | undefined, yes: boolean): Promise<Database | null>; open(database: Database, mayTakeLast: boolean): Promise<Reader> }
const REAL: Tools = {
  choose: (db, yes) => chooseDatabase({ db, yes, isRun: true }),
  open: (database, mayTakeLast) => (database.kind === 'postgres' ? openPostgres(database, undefined, mayTakeLast) : openSqlite(database)),
};

class Interrupted extends Error {
  readonly signal: NodeJS.Signals;
  constructor(signal: NodeJS.Signals) { super(); this.signal = signal; }
}
class NotStarted extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number) { super(message); this.exitCode = exitCode; }
}

/** Our own words never go to standard output, which belongs to the command or to the JSON. */
const say = (text: string): void => { process.stderr.write(text); };

/** Takes what follows "rowripple run" and returns the exit code. */
export async function run(args: readonly string[], tools: Tools = REAL): Promise<number> {
  let progress = ' The command was not started.';
  let json: JsonTarget | undefined;
  let reader: Reader | undefined;
  const signals = catchSignals();
  const noPause = letGoWhenPaused(() => reader?.letGo?.());
  try {
    const jsonFile = removeOldResult(args);
    const options = optionsIn(args);
    if (options === 'help') { process.stdout.write(RUN_HELP); return 0; }
    const database = await signals.orStop(tools.choose(options.db, options.yes));
    if (!database) return OUR_FAILURE; // chooseDatabase has said why
    // Before the command runs, so that a wrong path doesn't cost its result.
    if (options.json !== undefined) json = prepareJson(options.json, jsonFile, database);
    reader = await signals.orStop(tools.open(database, options.mayTakeLast));
    const readOptions = { noTimeLimit: options.tables.flatMap(tablesCalled) };
    // Room can also be short for a moment only, before the command as well as after it.
    const before = await signals.orStop(readWithRoom(reader, readOptions, undefined, signals.stopped));
    mustExist(options.tables, before);

    const exitCode = await signals.whileRunning(start(options.command, options.json === '-'));
    progress = ` The command itself ended with exit code ${exitCode}.`;
    let result = trusted(before, await signals.orStop(readWithRoom(reader, readOptions, undefined, signals.stopped)));
    let late: number[] = [];
    let settleSeconds = signals.interrupted() ? 0 : options.settle;
    if (settleSeconds > 0) {
      await signals.orStop(wait(settleSeconds * 1000, undefined, { signal: signals.stopped }));
      try {
        const settled = trusted(before, await signals.orStop(readWithRoom(reader, readOptions, undefined, signals.stopped)));
        late = newRows(result, settled);
        result = settled;
      } catch (e) {
        if (!(e instanceof NoRoom)) throw e;
        settleSeconds = 0;
        say('\nPostgres had no connection to spare for the reading after --settle. This is the result from right after the command.\n');
      }
    }
    const ending = signals.interrupted() ? 'The command was stopped. Your app may still save something after this reading.\n' : exitCode !== 0 ? `The command ended with exit code ${exitCode}.\n` : '';
    const hint = settleSeconds === 0 && ending === '' ? '\nRead right after the command ended. For rows that your app saves later, add --settle 5.\n' : '';
    say(`\n${ending}${resultText(result, { colour: hasColour(), late: new Set(late) })}${hint}`);
    await json?.write({ ...result, run: { exitCode, settleSeconds, late } });
    return exitCode;
  } catch (e) {
    if (e instanceof NotStarted) { say(`${e.message}\n`); return e.exitCode; }
    if (e instanceof Interrupted) { say(`\nStopped, so there is no result.${progress}\n`); return 128 + os.constants.signals[e.signal]; }
    say(`${sentenceFor(e)}${progress}\n`);
    return OUR_FAILURE;
  } finally {
    json?.discard();
    await reader?.close();
    signals.release();
    noPause();
  }
}

const OPTIONS = { db: { type: 'string' }, table: { type: 'string', multiple: true }, json: { type: 'string' }, 'use-last-connection': { type: 'boolean' }, yes: { type: 'boolean' }, settle: { type: 'string' }, help: { type: 'boolean', short: 'h' } } as const;

/** What belongs to RowRipple and not to the command. */
function beforeCommand(args: readonly string[]): string[] {
  const end = args.indexOf('--');
  return args.slice(0, end === -1 ? args.length : end);
}

/** How every result starts. A database or a file of somebody's own doesn't, so a wrong name costs nothing here. */
const OLD_RESULT = /^\s*\{\s*"format"\s*:\s*\d+\s*,\s*"database"\s*:\s*"(?:postgres|sqlite)"\s*,\s*"from"\s*:\s*\d{12,}\s*,/;

/**
 * Deletes what an earlier run wrote to the file of --json, so that no failure can leave it there to be taken
 * for the new result. Comes before all else, and reads the options loosely, because they can be wrong too.
 * Returns the real place of the file, if there was one: a link to it has to stay a link.
 */
function removeOldResult(args: readonly string[]): string | undefined {
  const { values: { json, help } } = parseArgs({ args: beforeCommand(args), options: OPTIONS, strict: false });
  if (help || typeof json !== 'string' || json === '-') return undefined;
  try {
    if (!statSync(json, { throwIfNoEntry: false })?.isFile()) return undefined;
    const file = realpathSync(json);
    const start = Buffer.alloc(100);
    const open = openSync(file, 'r');
    try { readSync(open, start); } finally { closeSync(open); }
    if (OLD_RESULT.test(start.toString())) rmSync(file);
    return file;
  } catch { throw new Error('RowRipple could not check or delete the old file that --json names. Delete it yourself, then try again.'); }
}

interface Options { readonly db: string | undefined; readonly tables: readonly string[]; readonly json: string | undefined; readonly settle: number; readonly mayTakeLast: boolean; readonly yes: boolean; readonly command: readonly string[] }

function optionsIn(args: readonly string[]): Options | 'help' {
  const end = args.indexOf('--');
  let values;
  try {
    ({ values } = parseArgs({ args: beforeCommand(args), options: OPTIONS }));
  } catch {
    // Node's message can repeat an address with its password.
    throw new Error(optionProblem(beforeCommand(args), OPTIONS, true) ?? 'RowRipple does not understand these options. Write the command after --, as in: npx rowripple run -- npm test. For the options: npx rowripple run --help');
  }
  if (values.help) return 'help';
  const command = end === -1 ? [] : args.slice(end + 1);
  if (command.length === 0) throw new Error('The command to run is missing. Write it after --, as in: npx rowripple run -- npm test.');
  const settle = values.settle ?? '0';
  if (!/^\d+(\.\d+)?$/.test(settle) || Number(settle) > LONGEST_WAIT) throw new Error(`--settle needs a number of seconds, at most ${LONGEST_WAIT}.`);
  if (values.json === '') throw new Error('--json needs the name of a file, or - for standard output.');
  return { db: values.db, tables: values.table ?? [], json: values.json, settle: Number(settle), mayTakeLast: values['use-last-connection'] ?? false, yes: values.yes ?? false, command };
}

function hasColour(): boolean {
  return process.stderr.isTTY && !process.env['NO_COLOR'] && process.env['TERM'] !== 'dumb';
}

interface JsonTarget { write(result: RunResult): Promise<void>; discard(): void }

/** `known` is the real place of a file that was there at the start. */
function prepareJson(target: string, known: string | undefined, database: Database): JsonTarget {
  if (target === '-') {
    return {
      write: (result) => new Promise((resolve, reject) => {
        const failed = (): void => reject(new Error('The JSON could not be written to standard output.'));
        process.stdout.once('error', failed);
        process.stdout.write(resultJson(result), (e) => { if (e) failed(); else resolve(); });
        say('The JSON on standard output holds real values from your database.\n');
      }),
      discard: () => {},
    };
  }
  const cannot = new Error('The file for --json could not be written. Check that its folder exists and that you may write there.');
  let file: string;
  let draft: string;
  let open: number | undefined;
  try {
    if (statSync(target, { throwIfNoEntry: false })?.isFile() === false) throw cannot;
    file = known ?? path.join(realpathSync(path.dirname(target)), path.basename(target));
    draft = `${file}.${process.pid}.part`;
  } catch { throw cannot; }
  if (database.kind === 'sqlite' && ['', '-wal', '-shm', '-journal'].some((end) => file === realpathSync(database.file) + end)) {
    throw new Error('--json names the database itself. Choose another file.');
  }
  // Written beside the target and then renamed: a failed run never leaves half a file.
  try { open = openSync(draft, 'wx', 0o600); } catch { throw cannot; }
  const discard = (): void => {
    if (open === undefined) return;
    closeSync(open);
    open = undefined;
    rmSync(draft, { force: true });
  };
  return {
    discard,
    async write(result) {
      try {
        writeFileSync(open!, resultJson(result));
        renameSync(draft, file);
        discard();
      } catch { throw cannot; }
      say(`${printable(target)} holds the whole result, with real values from your database.\n`);
    },
  };
}

/** With a terminal, Ctrl+C reaches the command directly. Without one, it gets a process group that we can signal. */
const HAS_TERMINAL = [0, 1, 2].some((fd) => tty.isatty(fd));
const OWN_GROUP = !HAS_TERMINAL && process.platform !== 'win32';

/** `quiet` sends the command's output to standard error, so that it can't mix with our JSON. */
function start([name = '', ...args]: readonly string[], quiet: boolean): ChildProcess {
  const script = process.platform === 'win32' ? startOfScript(name, args) : null;
  const options: SpawnOptions = { stdio: ['inherit', quiet ? 2 : 'inherit', 'inherit'], detached: OWN_GROUP, windowsVerbatimArguments: script !== null };
  try { return spawn(script?.file ?? name, script?.args ?? args, options); } catch (e) { throw cannotStart(name, (e as NodeJS.ErrnoException).code); }
}

const cannotStart = (name: string, code?: string): NotStarted =>
  new NotStarted(whyNotStarted(printable(name), code), code === 'ENOENT' ? NOT_FOUND : CANNOT_START);

/** Milliseconds. */
const ONE_PRESS = 300;

/** Stops our own work at once on Ctrl+C, but leaves a running command the time to end by itself. */
function catchSignals(): {
  /** Fails when a signal comes before `work` is done. */
  orStop<T>(work: Promise<T>): Promise<T>;
  /** Resolves with the exit code. */
  whileRunning(child: ChildProcess): Promise<number>;
  /** Aborted when a signal came before the work was done. */
  readonly stopped: AbortSignal;
  /** Whether a signal came while the command was running. */
  interrupted(): boolean;
  release(): void;
} {
  let child: ChildProcess | undefined;
  let count = 0;
  let last = -Infinity;
  const abort = new AbortController();
  let stop: (e: Interrupted) => void;
  const stopped = new Promise<never>((_resolve, reject) => { stop = reject; });
  stopped.catch(() => {});
  const send = (to: ChildProcess, signal: NodeJS.Signals): void => {
    if (!OWN_GROUP) { to.kill(signal); return; }
    try { process.kill(-to.pid!, signal); } catch { /* it has ended */ }
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    // npx passes Ctrl+C on, so one press arrives twice.
    const isEcho = performance.now() - last < ONE_PRESS;
    last = performance.now();
    if (isEcho) return;
    if (!child) { abort.abort(); stop(new Interrupted(signal)); return; }
    count++;
    if (count > 2) send(child, 'SIGKILL');
    else if (signal !== 'SIGINT' || !HAS_TERMINAL) send(child, signal);
    if (count === 2) say('\nThe command is still running. Press Ctrl+C once more to end it by force.\n');
  };
  const caught = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of caught) process.on(signal, onSignal);
  return {
    orStop: (work) => { work.catch(() => {}); return Promise.race([work, stopped]); },
    whileRunning: (running) => new Promise((resolve, reject) => {
      child = running;
      running.once('error', (e: NodeJS.ErrnoException) => { if (running.pid === undefined) reject(cannotStart(running.spawnfile, e.code)); });
      running.once('exit', (code, signal) => {
        // A shell starts its background commands so that they ignore Ctrl+C.
        if (count > 0 && OWN_GROUP) send(running, 'SIGTERM');
        child = undefined;
        resolve(code ?? 128 + os.constants.signals[signal!]);
      });
    }),
    stopped: abort.signal,
    interrupted: () => count > 0,
    release: () => { for (const signal of caught) process.removeListener(signal, onSignal); },
  };
}
