/** For each option: whether a value follows it. */
export type Known = Readonly<Record<string, { readonly type: 'string' | 'boolean' }>>;

const RUN_ONLY = ['json', 'settle'];
/** An option as people type them. Anything else can hold a password and is not repeated. */
const NAME = /^--([a-z][a-z-]{0,30})$/i;

/**
 * What is wrong with these options, as one sentence that names the culprit. Node's own message can repeat an
 * address with its password. Returns null if nothing is.
 */
export function optionProblem(args: readonly string[], known: Known, isRun: boolean): string | null {
  for (const [i, arg] of args.entries()) {
    if (arg === '--') break;
    const [start = '', ...value] = arg.split('=');
    if (i > 0 && takesNext(args[i - 1]!, known)) continue;
    if (/^-[a-z]/i.test(start)) {
      if (['-h', '-v'].includes(start)) continue;
      // Only the letter: some programs take a password right after it.
      return `RowRipple has no option ${start.slice(0, 2)}.${isRun ? ' Options of the command come after --, as in: npx rowripple run -- npm test' : COMMAND}`;
    }
    const name = NAME.exec(start)?.[1]?.toLowerCase();
    if (!name) continue;
    const option = Object.hasOwn(known, name) ? known[name]! : undefined;
    if (!option && !isRun && RUN_ONLY.includes(name)) return `${start} works only with run, as in: npx rowripple run ${name === 'json' ? '--json changes.json' : '--settle 3'} -- npm test`;
    if (!option) {
      const close = Object.keys(known).find((k) => distance(k, name) <= (name.length > 4 ? 2 : 1));
      return `RowRipple has no option ${start}.${close ? ` Did you mean --${close}?` : ''} For the list: npx rowripple ${isRun ? 'run ' : ''}--help`;
    }
    const next = args[i + 1];
    if (option.type === 'string' && value.length === 0 && (next === undefined || (next !== '-' && next.startsWith('-')))) return `${start} needs a value after it, as in: ${EXAMPLES[name] ?? `${start} VALUE`}`;
    if (option.type === 'boolean' && value.length > 0) return `${start} takes no value.`;
  }
  return null;
}
const COMMAND = ' To see which rows a command changes, write run -- before it: npx rowripple run -- npm test';
const EXAMPLES: Readonly<Record<string, string>> = { db: '--db postgres://dev@localhost:5432/shop', table: '--table orders', json: '--json changes.json (or --json - for standard output)', settle: '--settle 3' };

function takesNext(arg: string, known: Known): boolean {
  const name = NAME.exec(arg)?.[1];
  return arg.startsWith('--') && name !== undefined && Object.hasOwn(known, name) && known[name]!.type === 'string';
}

/** How many letters to add, remove or replace. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + Number(a[i - 1] !== b[j - 1])));
    row = next;
  }
  return row[b.length]!;
}
