import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { prepareSave } from '../privacy/index.ts';
import type { Session, SessionState } from '../session/index.ts';
import { count, pageData, type AppLink, type PageData } from './data.ts';
import { CONTENT_POLICY, pageHtml, partsOf, type Parts } from './html.ts';
import { saveScreens, type Answer } from './save/index.ts';

export interface Page {
  readonly address: string;
  /** Shows a link to the app that is being watched, for example "Back to the demo shop". */
  linkTo(name: string, address: string): void;
  close(): Promise<void>;
}

const HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': CONTENT_POLICY,
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  // Not "no-referrer": browsers would then send "Origin: null" with our own buttons.
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

const LARGEST_FORM = 10_000;
/** Room for a few thousand ticked columns. */
const LARGEST_CHOICE = 100_000;

/**
 * Shows a session on a page that only this computer can open, and only with the secret in its address.
 * `database`: its name, for the user.
 */
export async function startPage(session: Session, database: string | null = null): Promise<Page> {
  const secret = randomBytes(24).toString('base64url');
  let host = '';
  let app: AppLink | null = null;
  const current = (): PageData => pageData(session.state(), app, database);
  const steps = new Map<string | undefined, (table: string) => Promise<unknown>>([
    ['check', session.checkNow], ['next', session.startNext],
    ['mute', (table) => session.mute(table, true)], ['unmute', (table) => session.mute(table, false)],
    ['normal', session.treatAsNormal],
  ]);

  const saving = saveScreens();
  const saves = new Map([['save', saving.update], ['file', saving.file]]);

  const answer = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const send = (status: number, body: string, extra: http.OutgoingHttpHeaders = {}): void => {
      res.writeHead(status, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8', ...extra }).end(body);
    };
    if (!isOurs(req, host)) return send(403, 'Refused. Open the address that RowRipple printed.\n');
    const [, given = '', place, ...rest] = (req.url ?? '').split('/');
    if (!sameText(given, secret) || place === undefined || rest.length > 0) return send(404, 'Not found. Open the address that RowRipple printed.\n');
    if (req.method === 'GET' && place === '') return send(200, pageHtml(current()), { 'content-type': 'text/html; charset=utf-8' });
    if (req.method === 'GET' && place === 'events') return stream(session, current, res);
    const reply = ({ status, headers, body }: Answer): void => send(status, body, headers);
    if (req.method === 'GET' && (place === 'save' || place === 'save-previous')) {
      const { action: current, previous } = session.state();
      const action = place === 'save' ? current : previous;
      if (action === null) return send(303, '', { location: './' });
      const background = action.result.changes.filter((_, i) => action.background[i]).map((c) => c.table);
      return reply(saving.open(prepareSave(action.result, background, action.later.map((ms) => ms !== null)), remarkOn(action)));
    }
    if (req.method === 'GET' && place.startsWith('preview-')) return reply(saving.preview(place.slice('preview-'.length)));
    const step = req.method === 'POST' ? steps.get(place) : undefined;
    const save = req.method === 'POST' ? saves.get(place) : undefined;
    if (!step && !save) return send(404, 'Not found.\n');
    const form = await formOf(req, save ? LARGEST_CHOICE : LARGEST_FORM);
    if (!form) return send(413, 'Too large.\n');
    if (save) return reply(save(form));
    // A failure is part of the session's state, so the page shows it.
    await step!(form.get('table') ?? '').catch(() => {});
    send(303, '', { location: './' });
  };

  const server = http.createServer((req, res) => { answer(req, res).catch(() => res.destroy()); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(0, '127.0.0.1', resolve); });
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    address: `http://${host}/${secret}/`,
    linkTo(name, address) {
      if (!/^https?:$/.test(new URL(address).protocol)) throw new Error('A link back to the app must be a web address.');
      app = { name, address };
    },
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

/** The report has no place for this, so the person who saves it is told. */
function remarkOn({ result, background }: NonNullable<SessionState['action']>): string {
  const rows = background.filter(Boolean).length;
  const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB');
  const about = `This report is about one action, from ${clock(result.from)} to ${clock(result.to)}.`;
  return rows === 0 ? about : `${about} It also holds ${count(rows, 'row')} from tables that were already changing before your click. To leave them out, go back and ignore those tables.`;
}

/** Sends the parts of the page that differ from what this browser already has, whenever the session changes. */
function stream(session: Session, current: () => PageData, res: http.ServerResponse): void {
  res.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream; charset=utf-8' });
  let sent: Partial<Parts> = {};
  let waiting = false;
  const send = (): void => {
    waiting = false;
    const parts = partsOf(current());
    const news = Object.entries(parts).filter(([id, html]) => sent[id as keyof Parts] !== html);
    sent = parts;
    if (news.length > 0) res.write(`data: ${JSON.stringify(Object.fromEntries(news))}\n\n`);
  };
  // Several changes in one go make one message, and a slow browser gets only the latest state.
  const soon = (): void => {
    if (waiting) return;
    waiting = true;
    if (res.writableNeedDrain) res.once('drain', send); else setImmediate(send);
  };
  res.on('close', session.onChange(soon));
  send();
}

async function formOf(req: http.IncomingMessage, most: number): Promise<URLSearchParams | undefined> {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > most) return undefined; }
  return new URLSearchParams(text);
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
