import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import tty from 'node:tty';
import { parseArgs } from 'node:util';
import type { Change, Database, Reader, Result } from '../core/result.ts';
import { resultJson, type RunResult } from '../outputs/json/index.ts';
import { resultText } from '../outputs/terminal/index.ts';
import { openPostgres } from '../readers/postgres/index.ts';
import { openSqlite } from '../readers/sqlite/index.ts';
import { trusted } from '../session/action.ts';
import { chooseDatabase } from './find-db/index.ts';

/** RowRipple itself failed. 70 is "internal software error" in the old sysexits list, and rare elsewhere. */
export const OUR_FAILURE = 70;
const NOT_FOUND = 127;
const CANNOT_START = 126;
const LONGEST_WAIT = 3600;

export const RUN_HELP = `Usage: npx rowripple run [options] -- <command> [arguments]

Reads the database, runs the command, reads again and shows which rows changed.
The command gets its arguments exactly as written, without a shell. For pipes: -- sh -c "a | b"

Options:
  --db <address>      Postgres address or SQLite file. Without it, RowRipple looks for one and asks.
  --json <file>       Also write the whole result, with real values from the database, as JSON.
  --json -            Write that JSON to standard output. The command's own output then goes to standard error.
  --settle <seconds>  Read again after this wait, and mark what was saved late.

Exit code: that of the command. ${OUR_FAILURE} if RowRipple itself failed, ${NOT_FOUND} if the command was not found,
${CANNOT_START} if it could not be started, 128 plus the signal number if a signal ended it.
`;

/** Replaced in tests. */
export interface Tools { choose(db: string | undefined): Promise<Database | null>; open(database: Database): Promise<Reader> }
const REAL: Tools = {
  choose: (db) => chooseDatabase({ db }),
  open: (database) => (database.kind === 'postgres' ? openPostgres(database) : openSqlite(database)),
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
  try {
    const options = readOptions(args);
    if (options === 'help') { process.stdout.write(RUN_HELP); return 0; }
    const database = await signals.orStop(tools.choose(options.db));
    if (!database) return OUR_FAILURE; // chooseDatabase has said why
    // Before the command runs, so that a wrong path doesn't cost its result.
    if (options.json !== undefined) json = prepareJson(options.json, database);
    reader = await signals.orStop(tools.open(database));
    const before = await signals.orStop(reader.read());

    const exitCode = await signals.whileRunning(start(options.command, options.json === '-'));
    progress = ` The command itself ended with exit code ${exitCode}.`;
    let result = trusted(before, await signals.orStop(reader.read()));
    let late: number[] = [];
    const settleSeconds = signals.interrupted() ? 0 : options.settle;
    if (settleSeconds > 0) {
      await signals.orStop(wait(settleSeconds * 1000));
      const settled = trusted(before, await signals.orStop(reader.read()));
      late = newChanges(result, settled);
      result = settled;
    }
    say(`\n${resultText(result, { colour: hasColour(), late: new Set(late) })}`);
    await json?.write({ ...result, run: { exitCode, settleSeconds, late } });
    return exitCode;
  } catch (e) {
    if (e instanceof NotStarted) { say(`${e.message}\n`); return e.exitCode; }
    if (e instanceof Interrupted) { say(`\nStopped, so there is no result.${progress}\n`); return 128 + os.constants.signals[e.signal]; }
    say(`${(e as Error).message}${progress}\n`);
    return OUR_FAILURE;
  } finally {
    json?.discard();
    await reader?.close();
    signals.release();
  }
}

interface Options { readonly db: string | undefined; readonly json: string | undefined; readonly settle: number; readonly command: readonly string[] }

function readOptions(args: readonly string[]): Options | 'help' {
  const end = args.indexOf('--');
  const own = end === -1 ? args : args.slice(0, end);
  let values;
  try {
    ({ values } = parseArgs({ args: [...own], options: { db: { type: 'string' }, json: { type: 'string' }, settle: { type: 'string' }, help: { type: 'boolean', short: 'h' } } }));
  } catch {
    // Node's message can repeat an address with its password.
    throw new Error('RowRipple does not understand these options. Write the command after --, as in: npx rowripple run -- npm test. "npx rowripple run --help" lists the options.');
  }
  if (values.help) return 'help';
  const command = end === -1 ? [] : args.slice(end + 1);
  if (command.length === 0) throw new Error('The command to run is missing. Write it after --, as in: npx rowripple run -- npm test.');
  const settle = values.settle ?? '0';
  if (!/^\d+(\.\d+)?$/.test(settle) || Number(settle) > LONGEST_WAIT) throw new Error(`--settle needs a number of seconds, at most ${LONGEST_WAIT}.`);
  if (values.json === '') throw new Error('--json needs the name of a file, or - for standard output.');
  return { db: values.db, json: values.json, settle: Number(settle), command };
}

/** Positions of the changes in `now` that `first` does not have. Equal rows are told apart by counting. */
function newChanges(first: Result, now: Result): number[] {
  const waiting = new Map<string, number>();
  const id = (c: Change): string => JSON.stringify([c.table, c.kind, c.before, c.after]);
  for (const c of first.changes) waiting.set(id(c), (waiting.get(id(c)) ?? 0) + 1);
  return now.changes.flatMap((c, at) => {
    const n = waiting.get(id(c)) ?? 0;
    waiting.set(id(c), n - 1);
    return n > 0 ? [] : at;
  });
}

function hasColour(): boolean {
  return process.stderr.isTTY && !process.env['NO_COLOR'] && process.env['TERM'] !== 'dumb';
}

interface JsonTarget { write(result: RunResult): Promise<void>; discard(): void }

function prepareJson(target: string, database: Database): JsonTarget {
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
    const known = statSync(target, { throwIfNoEntry: false });
    if (known && !known.isFile()) throw cannot;
    file = known ? realpathSync(target) : path.join(realpathSync(path.dirname(target)), path.basename(target));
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
      say(`${target} holds the whole result, with real values from your database.\n`);
    },
  };
}

/** With a terminal, Ctrl+C reaches the command directly. Without one, it gets a process group that we can signal. */
const HAS_TERMINAL = [0, 1, 2].some((fd) => tty.isatty(fd));
const OWN_GROUP = !HAS_TERMINAL && process.platform !== 'win32';

/** `quiet` sends the command's output to standard error, so that it can't mix with our JSON. */
function start([name = '', ...args]: readonly string[], quiet: boolean): ChildProcess {
  try { return spawn(name, args, { stdio: ['inherit', quiet ? 2 : 'inherit', 'inherit'], detached: OWN_GROUP }); } catch { throw cannotStart(name); }
}

const cannotStart = (name: string, code?: string): NotStarted => (code === 'ENOENT'
  ? new NotStarted(`The command "${name}" was not found. RowRipple starts it without a shell. For shell syntax use: -- sh -c "..."`, NOT_FOUND)
  : new NotStarted(`The command "${name}" could not be started${code ? ` (${code})` : ''}.`, CANNOT_START));

/** Stops our own work at once on Ctrl+C, but leaves a running command the time to end by itself. */
function catchSignals(): {
  /** Fails when a signal comes before `work` is done. */
  orStop<T>(work: Promise<T>): Promise<T>;
  /** Resolves with the exit code. */
  whileRunning(child: ChildProcess): Promise<number>;
  /** Whether a signal came while the command was running. */
  interrupted(): boolean;
  release(): void;
} {
  let child: ChildProcess | undefined;
  let count = 0;
  let stop: (e: Interrupted) => void;
  const stopped = new Promise<never>((_resolve, reject) => { stop = reject; });
  stopped.catch(() => {});
  const send = (to: ChildProcess, signal: NodeJS.Signals): void => {
    if (!OWN_GROUP) { to.kill(signal); return; }
    try { process.kill(-to.pid!, signal); } catch { /* it has ended */ }
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (!child) { stop(new Interrupted(signal)); return; }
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
    interrupted: () => count > 0,
    release: () => { for (const signal of caught) process.removeListener(signal, onSignal); },
  };
}
