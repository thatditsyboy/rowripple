import type { Link, TableRef } from '../core/result.ts';

export interface ColumnChoice { readonly table: TableRef; readonly column: string }

export const choiceId = ({ table, column }: ColumnChoice): string => JSON.stringify([table.schema, table.name, column]);

/**
 * Columns joined by a declared link hold the same values, so showing one can give away the others.
 * Returns a function from ticked columns to the offered columns that are linked to them but not ticked.
 *
 * Every link counts, even through a table that didn't change: two columns that both point at
 * customers.id give each other away although customers is not in the result.
 */
export function linkedColumns(links: readonly Link[], offered: readonly ColumnChoice[]): (ticked: readonly ColumnChoice[]) => ColumnChoice[] {
  const neighbours = new Map<string, string[]>();
  const join = (a: string, b: string): void => { neighbours.set(a, [...(neighbours.get(a) ?? []), b]); };
  for (const link of links) {
    link.fromColumns.forEach((column, i) => {
      const from = choiceId({ table: link.from, column });
      const to = choiceId({ table: link.to, column: link.toColumns[i]! });
      join(from, to);
      join(to, from);
    });
  }
  // Asked once for every column, so it must not go through all of them each time.
  const place = new Map(offered.map((c, i) => [choiceId(c), i]));
  return (ticked) => {
    const start = new Set(ticked.map(choiceId));
    const reached = new Set(start);
    // A Set also visits what is added to it during the loop, so this follows whole chains.
    for (const id of reached) for (const next of neighbours.get(id) ?? []) reached.add(next);
    return [...reached].filter((id) => !start.has(id) && place.has(id)).map((id) => place.get(id)!).sort((a, b) => a - b).map((i) => offered[i]!);
  };
}
