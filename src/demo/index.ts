import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { checkoutPage, CONTENT_POLICY, messagePage, thanksPage } from './pages.ts';
import { basket, fillShop, placeOrder } from './shop.ts';

export interface Shop {
  /** The shop's SQLite file, in a temporary folder of its own. */
  readonly file: string;
  /** Opens the shop's web page and returns its address. `rowripple` is the page it leads to after an order. */
  open(rowripple: string): Promise<string>;
  /** Closes the shop and removes its folder. */
  close(): Promise<void>;
}

const HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': CONTENT_POLICY,
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  // Not "no-referrer": browsers would then send "Origin: null" with our own button.
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};
const LARGEST_FORM = 1000;

/** The caller hands over Node's SQLite, because loading it prints a warning that only RowRipple's reader silences. */
export function createShop(sqlite: { readonly DatabaseSync: typeof DatabaseSync }): Shop {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'rowripple-demo-'));
  const file = path.join(folder, 'shop.db');
  // Waits while another program reads the file, instead of failing the order.
  const db = new sqlite.DatabaseSync(file, { timeout: 2000 });
  fillShop(db);
  let server: http.Server | undefined;
  return {
    file,
    async open(rowripple) {
      const secret = randomBytes(24).toString('base64url');
      const answer = shopAnswers(db, secret, rowripple);
      server = http.createServer((req, res) => { answer(req, res).catch(() => res.destroy()); });
      await new Promise<void>((resolve, reject) => { server!.once('error', reject).listen(0, '127.0.0.1', resolve); });
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/${secret}/`;
    },
    async close() {
      if (server) await new Promise((resolve) => { server!.close(resolve); server!.closeAllConnections(); });
      db.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

function shopAnswers(db: DatabaseSync, secret: string, rowripple: string): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  /** The order of each checkout page, so that a double click buys one bell and not two. */
  const orders = new Map<string, number>();

  return async (req, res) => {
    const send = (status: number, body: string, extra: http.OutgoingHttpHeaders = {}): void => {
      res.writeHead(status, { ...HEADERS, 'content-type': 'text/html; charset=utf-8', ...extra }).end(body);
    };
    if (!isOurs(req)) return send(403, messagePage('Refused', 'Open the address printed in the terminal.'));
    const url = new URL(req.url ?? '/', 'http://shop');
    const [, given = '', place, ...rest] = url.pathname.split('/');
    if (!sameText(given, secret) || rest.length > 0) return send(404, messagePage('Not found', 'Open the address printed in the terminal.'));

    if (req.method === 'GET' && place === '') return send(200, checkoutPage(basket(db), randomBytes(12).toString('base64url')));
    if (req.method === 'GET' && place === 'thanks') {
      const order = Number(url.searchParams.get('order'));
      if ([...orders.values()].includes(order)) return send(200, thanksPage(basket(db), order, rowripple));
    }
    if (req.method === 'POST' && place === 'order') {
      const token = (await formOf(req)).get('token') ?? '';
      const order = orders.get(token) ?? placeOrder(db);
      if (order === null) return send(303, '', { location: './' });
      orders.set(token, order);
      return send(303, '', { location: `thanks?order=${order}` });
    }
    send(404, messagePage('Not found', '<a href="./">Back to the shop</a>'));
  };
}

async function formOf(req: http.IncomingMessage): Promise<URLSearchParams> {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > LARGEST_FORM) throw new Error('too large'); }
  return new URLSearchParams(text);
}

/** Host stops other names that point at this computer; Origin stops other websites from placing orders. */
function isOurs({ headers, method, socket }: http.IncomingMessage): boolean {
  const host = `127.0.0.1:${socket.localPort}`;
  if (headers.host !== host) return false;
  return headers.origin === `http://${host}` || (headers.origin === undefined && method === 'GET');
}

function sameText(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}
