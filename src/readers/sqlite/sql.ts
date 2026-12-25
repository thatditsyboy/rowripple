export const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The words, names and signs of a statement that SQLite has accepted, without comments and quotes. */
export function tokens(sql: string): string[] {
  const parts = sql.match(/\/\*[\s\S]*?(?:\*\/|$)|--[^\n]*|"(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\]|[\w$\u0080-\uffff]+|\S/g) ?? [];
  return parts.filter((p) => !/^(\/\*|--)/.test(p)).map((p) => {
    if (p.length < 2 || !/^["'`[]/.test(p)) return p;
    return p.startsWith('[') ? p.slice(1, -1) : p.slice(1, -1).replaceAll(p[0]! + p[0]!, p[0]!);
  });
}

/** SQLite ignores capitals in names, but only for the letters A to Z. */
export const fold = (name: string): string => name.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Joins in halves, because SQLite limits how deep an expression may go. */
export function joined(parts: readonly string[], sign: string): string {
  if (parts.length < 3) return parts.join(sign);
  const half = parts.length >> 1;
  return `(${joined(parts.slice(0, half), sign)})${sign}(${joined(parts.slice(half), sign)})`;
}
