import type { DatabaseSync } from 'node:sqlite';

/** Bell & Spoke, a made-up shop with one product. This file is the whole shop; the rest is web pages. */

const TABLES = `
CREATE TABLE products    (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL);
CREATE TABLE stock       (product_id INTEGER PRIMARY KEY REFERENCES products, quantity INTEGER NOT NULL);
CREATE TABLE customers   (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, address TEXT NOT NULL);
CREATE TABLE orders      (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers, total_cents INTEGER NOT NULL, status TEXT NOT NULL, placed_at TEXT NOT NULL);
CREATE TABLE order_items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders, product_id INTEGER NOT NULL REFERENCES products, quantity INTEGER NOT NULL);
CREATE TABLE emails      (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders, to_address TEXT NOT NULL, template TEXT NOT NULL, queued_at TEXT NOT NULL);

INSERT INTO products    VALUES (8, 'Brass bicycle bell', 2400);
INSERT INTO stock       VALUES (8, 12);
INSERT INTO customers   VALUES (16, 'Grace Sample', 'grace@example.test', '2 Sample Street, Exampleton'), (17, 'Ada Example', 'ada@example.test', '1 Sample Street, Exampleton');
INSERT INTO orders      VALUES (1041, 16, 2400, 'paid', '2025-03-01T09:30:00.000Z');
INSERT INTO order_items VALUES (2209, 1041, 8, 1);
INSERT INTO emails      VALUES (500, 1041, 'grace@example.test', 'order_confirmed', '2025-03-01T09:30:00.000Z');
`;
/** Everybody who opens the demo is Ada, with one bell in the basket. */
const ADA = 17;
const BELL = 8;

export interface Basket { readonly product: string; readonly cents: number; readonly inStock: number; readonly name: string; readonly email: string; readonly address: string }

export function fillShop(db: DatabaseSync): void {
  db.exec(TABLES);
}

export function basket(db: DatabaseSync): Basket {
  return db.prepare(`
    SELECT products.name AS product, price_cents AS cents, quantity AS inStock, customers.name, email, address
    FROM products JOIN stock ON product_id = products.id JOIN customers ON customers.id = ?
    WHERE products.id = ?`).get(ADA, BELL) as unknown as Basket;
}

/** Returns the number of the new order, or null if the bell is sold out. */
export function placeOrder(db: DatabaseSync): number | null {
  const { cents, inStock } = basket(db);
  if (inStock === 0) return null;
  db.exec('BEGIN');
  try {
    const order = Number(db.prepare("INSERT INTO orders (customer_id, total_cents, status, placed_at) VALUES (?, ?, 'new', ?)").run(ADA, cents, now()).lastInsertRowid);
    db.prepare('INSERT INTO order_items (order_id, product_id, quantity) VALUES (?, ?, 1)').run(order, BELL);
    db.prepare('UPDATE stock SET quantity = quantity - 1 WHERE product_id = ?').run(BELL);
    takePayment(db, order);
    queueConfirmation(db, order); // The planted mistake: takePayment has already done this.
    db.exec('COMMIT');
    return order;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function takePayment(db: DatabaseSync, order: number): void {
  db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?").run(order);
  queueConfirmation(db, order);
}

/** No email is ever sent. A real shop would have another program that sends what is in this table. */
function queueConfirmation(db: DatabaseSync, order: number): void {
  db.prepare(`
    INSERT INTO emails (order_id, to_address, template, queued_at)
    SELECT orders.id, email, 'order_confirmed', ? FROM orders JOIN customers ON customers.id = customer_id WHERE orders.id = ?`).run(now(), order);
}

const now = (): string => new Date().toISOString();
