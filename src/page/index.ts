import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Session } from '../session/index.ts';
import { CONTENT_POLICY, pageHtml } from './html.ts';

export interface Page { readonly address: string; close(): Promise<void> }

const HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': CONTENT_POLICY,
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  // Not "no-referrer": browsers would then send "Origin: null" with our own buttons.
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

/** Shows a session on a page that only this computer can open, and only with the secret in its address. */
export async function startPage(session: Session): Promise<Page> {
  const secret = randomBytes(24).toString('base64url');
  const steps = new Map([['POST check', session.checkNow], ['POST next', session.startNext]]);
  let host = '';
  let error: string | null = null;

  const answer = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const send = (status: number, body: string, extra: http.OutgoingHttpHeaders = {}): void => {
      res.writeHead(status, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8', ...extra }).end(body);
    };
    req.resume();
    if (!isOurs(req, host)) return send(403, 'Refused. Open the address that RowRipple printed.\n');
    const [, given = '', place, ...rest] = (req.url ?? '').split('/');
    if (!sameText(given, secret) || place === undefined || rest.length > 0) return send(404, 'Not found. Open the address that RowRipple printed.\n');
    if (req.method === 'GET' && place === '') return send(200, pageHtml(session.state(), error), { 'content-type': 'text/html; charset=utf-8' });
    const step = steps.get(`${req.method} ${place}`);
    if (!step) return send(404, 'Not found.\n');
    try { await step(); error = null; } catch (e) { error = e instanceof Error ? e.message : 'Something went wrong. Try again.'; }
    send(303, '', { location: './' });
  };

  const server = http.createServer((req, res) => void answer(req, res));
  await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(0, '127.0.0.1', resolve); });
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    address: `http://${host}/${secret}/`,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

/** Host stops other names that point at this computer; Origin stops other websites from pressing buttons. */
function isOurs({ headers, method }: http.IncomingMessage, host: string): boolean {
  if (headers.host !== host) return false;
  return headers.origin === `http://${host}` || (headers.origin === undefined && method === 'GET');
}

function sameText(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}
