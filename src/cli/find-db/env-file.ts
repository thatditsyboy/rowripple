/** Reads .env text as data. Nothing in it is ever run. */

export type Env = Readonly<Record<string, string | undefined>>;

interface Entry { readonly text: string; /** In single quotes, where $ has no meaning. */ readonly literal: boolean }
export type EnvFile = ReadonlyMap<string, Entry>;

/** Far beyond any real address. They keep the work in proportion to the size of the file. */
const LONGEST_VALUE = 10_000;
const DEEPEST_NESTING = 10;
const GROWTH = 10;

export function parseEnvFile(source: string): EnvFile {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const entries = new Map<string, Entry>();
  const name = /[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*/y;
  let at = 0;
  while (at < text.length) {
    name.lastIndex = at;
    const found = name.exec(text);
    if (found) {
      at = name.lastIndex;
      // Quoted text may span lines, so that a line inside a private key is not taken for a setting.
      const quoted = quotedAt(text, at);
      if (quoted) at = quoted.end;
      entries.set(found[1]!, quoted?.entry ?? { text: withoutComment(restOfLine(text, at)), literal: false });
    }
    at += restOfLine(text, at).length + 1;
  }
  return entries;
}

function quotedAt(text: string, start: number): { entry: Entry; end: number } | undefined {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return undefined;
  let end = start + 1;
  while (end < text.length && text[end] !== quote) end += text[end] === '\\' && quote === '"' ? 2 : 1;
  if (end >= text.length) return undefined;
  const inside = text.slice(start + 1, end);
  return { entry: { text: quote === '"' ? inside.replaceAll('\\"', '"') : inside, literal: quote === "'" }, end: end + 1 };
}

function restOfLine(text: string, at: number): string {
  const end = text.indexOf('\n', at);
  return text.slice(at, end === -1 ? undefined : end);
}

/** A # starts a comment only after a space: passwords contain # too. */
function withoutComment(line: string): string {
  const comment = line.search(/(?:^|\s)#/);
  return (comment === -1 ? line : line.slice(0, comment)).trim();
}

/** The value of a variable. Undefined if it has none, needs a command to be run, or is absurdly long. */
export type Values = (name: string) => string | undefined;

/** Fills in references, from the file first and then from `env`. Each variable is worked out only once. */
export function valuesOf(file: EnvFile, env: Env): Values {
  const known = new Map<string, string | undefined>();
  let room = LONGEST_VALUE;
  for (const { text } of file.values()) room += GROWTH * text.length;

  const lookUp = (name: string, depth: number): string | undefined => {
    if (known.has(name)) return known.get(name);
    const entry = file.get(name);
    if (!entry) return env[name];
    known.set(name, undefined); // what a variable that refers to itself finds
    const value = entry.text.length > LONGEST_VALUE || depth > DEEPEST_NESTING ? undefined : entry.literal ? entry.text : fill(entry.text, depth);
    known.set(name, value);
    return value;
  };
  const fill = (text: string, depth: number): string | undefined => {
    let complete = true;
    let length = text.length;
    const filled = text.replace(/\\\$|\$\(|\$\{([A-Za-z_]\w*)(?::?-([^{}]*))?\}|\$\{|\$([A-Za-z_]\w*)/g, (whole, braced?: string, fallback?: string, bare?: string) => {
      if (whole === '\\$') return '$';
      const wanted = braced ?? bare;
      const value = wanted !== undefined ? lookUp(wanted, depth + 1) || fallback : undefined;
      // A password may hold a plain $, so $word without a value is kept as it is written.
      if (value === undefined && bare !== undefined && !file.has(bare)) return whole;
      length += value?.length ?? 0;
      room -= value?.length ?? 0;
      if (value === undefined || length > LONGEST_VALUE || room < 0) { complete = false; return ''; }
      return value;
    });
    return complete ? filled : undefined;
  };
  return (name) => lookUp(name, 0);
}
