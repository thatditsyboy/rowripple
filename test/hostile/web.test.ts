// Other websites and other programs on this computer, against the live page and the save flow.
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { freshSqlite } from '../contract/sqlite-db.ts';
import { test } from '../time-limit.ts';
import { watching, type Watched } from './product.ts';

const SECRET_VALUE = 'planted-secret-value';

/** A page with one changed row and an open save screen, so that there is something to steal and to press. */
async function busyPage(use: (w: Watched, unchanged: () => Promise<void>) => Promise<void>): Promise<void> {
  const db = await freshSqlite('WAL')();
  try {
    await db.run('CREATE TABLE notes (id integer PRIMARY KEY, body text)');
    await watching(db.database, async (w) => {
      await db.run(`INSERT INTO notes VALUES (1, '${SECRET_VALUE}')`);
      await w.press('check');
      assert.ok((await w.page()).includes(SECRET_VALUE));
      // The write above also causes a reading by itself. Wait until that is over.
      for (let last = -1; last !== w.reads() || w.session.state().reading;) { last = w.reads(); await sleep(800); }
      const before = JSON.stringify(w.session.state());
      const reads = w.reads();
      await use(w, async () => {
        assert.equal(w.reads(), reads, 'a refused request caused a reading');
        assert.equal(JSON.stringify(w.session.state()), before, 'a refused request changed something');
      });
    });
  } finally { await db.close(); }
}

/** Sends a request as given, because fetch() forbids some headers and tidies paths. */
const ask = (address: string, { method = 'GET', path, headers = {}, body }: { method?: string; path?: string; headers?: http.OutgoingHttpHeaders; body?: string }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> => new Promise((resolve, reject) => {
  const { hostname, port, pathname } = new URL(address);
  const req = http.request({ hostname, port, method, path: path ?? pathname, headers }, (res) => {
    let text = '';
    res.setEncoding('utf8').on('data', (d) => { text += d; if (text.includes('\n\n') && String(res.headers['content-type']).startsWith('text/event-stream')) req.destroy(); });
    res.on('close', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
  });
  req.on('error', reject).end(body);
});

const PLACES = ['', 'events', 'save'];
const STEPS = ['check', 'next', 'mute', 'unmute', 'normal', 'save', 'file'];

test('another website can neither read nor press anything', async () => {
  await busyPage(async (w, unchanged) => {
    const own = new URL(w.address);
    const table = 'table=%5Bnull%2C%22notes%22%5D';
    const foreign = ['http://evil.example', 'null', `http://localhost:${own.port}`, `https://${own.host}`, `http://${own.hostname}:1`, `${own.origin}.evil.example`, `${own.origin}@evil.example`, ''];
    for (const origin of foreign) {
      for (const place of PLACES) assert.equal((await ask(w.address, { path: own.pathname + place, headers: { host: own.host, origin } })).status, 403, `GET ${place} from "${origin}"`);
      for (const step of STEPS) assert.equal((await ask(w.address, { method: 'POST', path: own.pathname + step, headers: { host: own.host, origin }, body: table })).status, 403, `POST ${step} from "${origin}"`);
    }
    // A form can be sent without an Origin by an old browser or another program, and never counts.
    for (const step of STEPS) assert.equal((await ask(w.address, { method: 'POST', path: own.pathname + step, headers: { host: own.host }, body: table })).status, 403);
    // A name of the attacker that points at this computer.
    for (const host of [`evil.example:${own.port}`, `localhost:${own.port}`, own.hostname, `${own.host}.`, `[::1]:${own.port}`]) {
      for (const place of PLACES) assert.equal((await ask(w.address, { path: own.pathname + place, headers: { host } })).status, 403, `host ${host}`);
    }
    await unchanged();
  });
});

test('no answer allows another website to read it, and links do not carry the address away', async () => {
  await busyPage(async (w) => {
    const own = new URL(w.address);
    for (const place of [...PLACES, 'nothing']) {
      const { headers, body } = await ask(w.address, { path: own.pathname + place, headers: { host: own.host } });
      assert.deepEqual(Object.keys(headers).filter((h) => h.startsWith('access-control')), []);
      assert.equal(headers['cache-control'], 'no-store', place);
      assert.equal(headers['x-content-type-options'], 'nosniff', place);
      assert.equal(headers['cross-origin-resource-policy'], 'same-origin', place);
      assert.equal(headers['cross-origin-opener-policy'], 'same-origin', place);
      assert.match(String(headers['referrer-policy']), /^(same-origin|no-referrer)$/);
      assert.match(String(headers['content-security-policy']), /default-src 'none'.*frame-ancestors 'none'/s, place);
      assert.ok(!body.includes(own.pathname), 'the secret address is written into the page');
    }
    const asked = await ask(w.address, { method: 'OPTIONS', path: `${own.pathname}check`, headers: { host: own.host, origin: 'http://evil.example', 'access-control-request-method': 'POST' } });
    assert.equal(asked.status, 403);
  });
});

test('another program without the secret gets nothing', async () => {
  await busyPage(async (w, unchanged) => {
    const own = new URL(w.address);
    const secret = own.pathname.slice(1, -1);
    assert.ok(secret.length >= 32, 'the secret is short enough to guess');
    const paths = ['/', '//', '/events', '/save', `/${secret.slice(0, -1)}/`, `/${secret}x/`, `/${secret.toUpperCase()}/`, `//${secret}/`, `/./${secret}/`, `/x/../${secret}/`, `/${encodeURIComponent('/')}${secret}/`, `/%00${secret}/`, `/?${secret}/`, '/preview-x', '/undefined/', '/null/'];
    for (const path of paths) {
      const { status, body } = await ask(w.address, { path, headers: { host: own.host } });
      assert.equal(status, 404, path);
      assert.ok(!body.includes(SECRET_VALUE) && !body.includes(secret));
    }
    for (const step of STEPS) assert.equal((await ask(w.address, { method: 'POST', path: `/${step}`, headers: { host: own.host, origin: own.origin } })).status, 404);
    // Following a link must never press a button.
    for (const step of STEPS.filter((s) => s !== 'save')) assert.equal((await ask(w.address, { path: own.pathname + step, headers: { host: own.host } })).status, 404, `GET ${step}`);
    for (const method of ['PUT', 'DELETE', 'PATCH', 'HEAD']) for (const place of ['', 'check', 'file']) assert.equal((await ask(w.address, { method, path: own.pathname + place, headers: { host: own.host, origin: own.origin } })).status, 404, `${method} ${place}`);
    await unchanged();
  });
});

test('other computers can not connect', async (t) => {
  const outside = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === 'IPv4')?.address;
  if (outside === undefined) { t.skip('this computer has no other address to try'); return; }
  await busyPage(async (w) => {
    const reached = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: outside, port: Number(new URL(w.address).port), timeout: 2000 });
      socket.on('connect', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false)).on('timeout', () => { socket.destroy(); resolve(false); });
    });
    assert.equal(reached, false);
  });
});

test('the save flow gives nothing for a guessed, old or changed form', async () => {
  await busyPage(async (w) => {
    const own = new URL(w.address);
    const post = (place: string, body: string): ReturnType<typeof ask> => ask(w.address, { method: 'POST', path: own.pathname + place, headers: { host: own.host, origin: own.origin, 'content-type': 'application/x-www-form-urlencoded' }, body });
    const screen = await w.saveScreen();
    const [id, preview] = ['screen', 'preview'].map((n) => new RegExp(`name="${n}" value="([^"]+)"`).exec(screen.html)![1]!);
    const bad = ['', 'screen=x', `screen=${id}`, `screen=${id}&preview=x`, `screen=${id}&preview=${preview}&column=0`, `screen=${id}&preview=${preview}&column=1`, `screen=${id}&preview=${preview}&column=99`,
      `screen=${id}&preview=${preview}&column=-1`, `screen=${id}&preview=${preview}&column=NaN`, `screen=${id}&preview=${preview}&column=__proto__`, `screen=__proto__&preview=${preview}`];
    for (const body of bad) {
      const answer = await post('file', body);
      assert.equal(answer.headers['content-disposition'], undefined, `a file was saved for ${body}`);
      assert.ok(!/^<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">\n<meta http-equiv/.test(answer.body));
    }
    for (const place of ['preview-', 'preview-x', 'preview-copy-', 'preview-__proto__', `preview-${id}`]) assert.equal((await ask(w.address, { path: own.pathname + place, headers: { host: own.host } })).status, 404, place);
  });
});

test('broken, huge and endless requests neither stop the page nor cause a reading', { timeout: 60_000 }, async () => {
  await busyPage(async (w, unchanged) => {
    const own = new URL(w.address);
    const raw = (bytes: string | Buffer): Promise<void> => new Promise((resolve) => {
      const socket = net.connect(Number(own.port), '127.0.0.1', () => { socket.write(bytes); setTimeout(() => socket.destroy(), 50); });
      socket.on('error', () => {}).on('close', () => resolve()).resume();
    });
    const head = `Host: ${own.host}\r\nOrigin: ${own.origin}\r\n`;
    const junk = [
      '\0\0\0\0', 'GET\r\n\r\n', 'GET / HTTP/9.9\r\n\r\n', `GET ${own.pathname} HTTP/1.1\r\nHost: evil.example\r\nHost: ${own.host}\r\n\r\n`, `GET ${'/a'.repeat(50_000)} HTTP/1.1\r\n${head}\r\n`,
      `POST ${own.pathname}check HTTP/1.1\r\n${head}Content-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET`, `POST ${own.pathname}check HTTP/1.1\r\n${head}Content-Length: 999999\r\n\r\nstart`,
      `GET http://evil.example/ HTTP/1.1\r\n${head}\r\n`, `CONNECT evil.example:80 HTTP/1.1\r\n${head}\r\n`, `GET ${own.pathname}events HTTP/1.1\r\n${head}Upgrade: websocket\r\nConnection: Upgrade\r\n\r\n`, Buffer.alloc(100_000, 0xff),
    ];
    for (const bytes of junk) await raw(bytes);
    const huge = await ask(w.address, { method: 'POST', path: `${own.pathname}mute`, headers: { host: own.host, origin: own.origin }, body: `table=${'x'.repeat(500_000)}` }).catch(() => ({ status: 413 }));
    assert.equal(huge.status, 413);
    // Pages that are opened and left again.
    await Promise.all(Array.from({ length: 60 }, () => ask(w.address, { path: `${own.pathname}events`, headers: { host: own.host } }).catch(() => {})));
    await unchanged();
    assert.ok((await w.page()).includes(SECRET_VALUE), 'the page no longer answers');
  });
});
