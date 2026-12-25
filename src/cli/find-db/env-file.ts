/** Reads .env text as data. Nothing in it is ever run. */

export type Env = Readonly<Record<string, string | undefined>>;

interface Entry { readonly text: string; /** In single quotes, where $ has no meaning. */ readonly literal: boolean }
export type EnvFile = ReadonlyMap<string, Entry>;

/** A file can refer to itself or multiply its own size. No real address needs this many references. */
const MOST_REFERENCES = 100;
const LONGEST_VALUE = 10_000;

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
const withoutComment = (line: string): string => line.replace(/(?:^|\s)#.*$/, '').trim();

/**
 * The value of `name` with its references filled in, from the file first and then from `env`.
 * Undefined if a reference has no value, or if the value needs a command to be run.
 */
export function valueOf(name: string, file: EnvFile, env: Env): string | undefined {
  let left = MOST_REFERENCES;
  const lookUp = (wanted: string): string | undefined => {
    const entry = file.get(wanted);
    if (!entry) return env[wanted];
    return entry.literal ? entry.text : fill(entry.text);
  };
  const fill = (text: string): string | undefined => {
    let complete = true;
    const filled = text.replace(/\\\$|\$\(|\$\{([A-Za-z_]\w*)(?::?-([^{}]*))?\}|\$\{|\$([A-Za-z_]\w*)/g, (whole, braced?: string, fallback?: string, bare?: string) => {
      if (whole === '\\$') return '$';
      const wanted = braced ?? bare;
      const value = wanted !== undefined && left-- > 0 ? lookUp(wanted) || fallback : undefined;
      // A password may hold a plain $, so $word without a value is kept as it is written.
      if (value === undefined && bare !== undefined && !file.has(bare)) return whole;
      if (value === undefined) complete = false;
      return value ?? '';
    });
    return complete && filled.length <= LONGEST_VALUE ? filled : undefined;
  };
  return lookUp(name);
}
