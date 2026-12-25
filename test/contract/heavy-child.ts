// Reads one database in a process of its own, with little memory, and prints what was read.
import { load, type Open } from './harness.ts';
import { openSimplePostgres } from './simple-postgres.ts';

const { which, password, ...database } = JSON.parse(process.argv[2]!);
const product = which === 'product' ? await load<Open>('readers/postgres/index.ts', 'openPostgres') : undefined;
const open: Open = product && 'value' in product ? product.value : (d) => openSimplePostgres(d, { noSizeLimit: which === 'greedy' });
const reader = await open({ ...database, password: () => password });
const { tables, notChecked } = await reader.read();
await reader.close();
console.log(JSON.stringify({ read: tables.map((t) => t.table.name), notChecked: notChecked.map((n) => [n.table.name, n.code]) }));
