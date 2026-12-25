import { tableId, type Reading, type TableRef } from '../core/result.ts';

/** Every table that a name typed by a person can mean. Names may hold dots, and `public` is Postgres's usual schema. */
export function tablesCalled(text: string): TableRef[] {
  const dots = [...text].flatMap((c, i) => (c === '.' ? [i] : []));
  const letters = [...text];
  return [
    { schema: null, name: text }, { schema: 'public', name: text },
    ...dots.map((i) => ({ schema: letters.slice(0, i).join(''), name: letters.slice(i + 1).join('') })),
  ];
}

/** Fails with one plain sentence if a name fits no table, because a typing mistake should not pass in silence. */
export function mustExist(names: readonly string[], { tables, notChecked }: Reading): void {
  const known = new Set([...tables, ...notChecked].map((x) => tableId(x.table)));
  const wrong = names.find((name) => !tablesCalled(name).some((t) => known.has(tableId(t))));
  if (wrong !== undefined) throw new Error(`There is no table called "${wrong}". Check the spelling, capitals included, and write the schema as well if it is not "public", for example sales.orders.`);
}
