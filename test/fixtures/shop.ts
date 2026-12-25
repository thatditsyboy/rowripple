import { FORMAT, type Result, type TableRef } from '../../src/core/result.ts';

export const t = (name: string, schema: string | null = 'public'): TableRef => ({ schema, name });

/** One order in a made-up shop. The same email row is added twice, and one table can't be read. */
export const shopResult: Result = {
  format: FORMAT, database: 'postgres', from: 1_766_640_000_000, to: 1_766_640_002_000,
  checked: [
    { table: t('orders'), rowsBefore: 41, rowsAfter: 42 },
    { table: t('stock'), rowsBefore: 9, rowsAfter: 9 },
    { table: t('emails'), rowsBefore: 80, rowsAfter: 82 },
    { table: t('products'), rowsBefore: 9, rowsAfter: 9 },
  ],
  notChecked: [{ table: t('payouts'), code: 'hidden-rows', reason: 'rows may be hidden from this user by row-level security' }],
  views: [],
  changes: [
    { table: t('orders'), kind: 'added', key: { id: '42' }, before: null, after: { id: '42', total: '49.00', status: 'pending' } },
    { table: t('stock'), kind: 'changed', key: { product_id: '8' }, before: { product_id: '8', quantity: '12' }, after: { product_id: '8', quantity: '11' }, changedColumns: ['quantity'] },
    { table: t('emails'), kind: 'added', key: { id: '81' }, before: null, after: { id: '81', order_id: '42', template: 'order_confirmed' } },
    { table: t('emails'), kind: 'added', key: { id: '82' }, before: null, after: { id: '82', order_id: '42', template: 'order_confirmed' } },
  ],
  links: [{ from: t('emails'), fromColumns: ['order_id'], to: t('orders'), toColumns: ['id'] }],
  findings: [{ rule: 'same-row-added-twice', table: t('emails'), changes: [2, 3], message: 'emails got 2 rows that differ only in id. This may be intended.' }],
  notes: [],
};
