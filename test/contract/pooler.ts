/**
 * A tiny connection pooler for tests. Like PgBouncer in transaction mode, it gives its one server
 * connection to whoever starts a transaction, takes it back when that ends, and resets nothing.
 */
import { createServer, type AddressInfo, type Socket } from 'node:net';
import pg from 'pg';
import type { PostgresDatabase } from '../../src/core/result.ts';

interface Guest { readonly socket: Socket; readonly held: Buffer[]; unanswered: number; gone: boolean }

const message = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const text = (...parts: string[]): Buffer => Buffer.from(parts.map((p) => `${p}\0`).join(''));

/** Cuts a stream into whole messages. The first one of a guest has no type letter. */
function cutter(each: (whole: Buffer, type: string) => void, startsUntyped = false): (chunk: Buffer) => void {
  let rest = Buffer.alloc(0);
  let untyped = startsUntyped;
  return (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    for (;;) {
      const at = untyped ? 0 : 1;
      if (rest.length < at + 4 || rest.length < at + rest.readInt32BE(at)) return;
      const whole = rest.subarray(0, at + rest.readInt32BE(at));
      rest = rest.subarray(whole.length);
      // A question about encryption is followed by a second untyped message.
      if (untyped) untyped = whole.readInt32BE(4) === ENCRYPT;
      each(whole, at === 0 ? '' : String.fromCharCode(whole[0]!));
    }
  };
}
const ENCRYPT = 80877103;

export async function startPooler(target: PostgresDatabase, name: string): Promise<{ port: number; close(): Promise<void> }> {
  // The driver logs in; after that its raw connection is ours.
  const login = new pg.Client({ host: target.hosts[0]!, port: target.port, user: target.user, database: target.database, password: target.password() ?? '', application_name: name });
  login.on('error', () => {});
  await login.connect();
  const version = (await login.query('SHOW server_version')).rows[0].server_version as string;
  const server = (login as unknown as { connection: { stream: Socket } }).connection.stream;
  for (const event of ['data', 'end', 'close', 'error']) server.removeAllListeners(event);
  server.on('error', () => {});

  const guests = new Set<Guest>();
  const waiting: Guest[] = [];
  let owner: Guest | undefined;

  const forward = (guest: Guest, whole: Buffer): void => {
    if (whole[0] === 0x51 || whole[0] === 0x53) guest.unanswered++; // Query or Sync: each gets one "ready"
    server.write(whole);
  };
  const next = (): void => {
    owner = waiting.shift();
    for (const whole of owner?.held.splice(0) ?? []) forward(owner!, whole);
  };
  const undo = (guest: Guest): void => forward(guest, message('Q', text('ROLLBACK')));

  server.on('data', cutter((whole, type) => {
    if (!owner?.gone) owner?.socket.write(whole);
    if (type !== 'Z' || !owner || --owner.unanswered > 0) return;
    if (whole[5] === 0x49) next(); // idle: the transaction is over
    else if (owner.gone) undo(owner);
  }));

  const listener = createServer((socket) => {
    const guest: Guest = { socket, held: [], unanswered: 0, gone: false };
    guests.add(guest);
    socket.on('error', () => {});
    socket.on('close', () => {
      guest.gone = true;
      guests.delete(guest);
      if (waiting.includes(guest)) waiting.splice(waiting.indexOf(guest), 1);
      if (owner === guest && guest.unanswered === 0) undo(guest);
    });
    socket.on('data', cutter((whole, type) => {
      if (type === 'X') { socket.end(); return; }
      if (type !== '') {
        if (owner === guest) forward(guest, whole);
        else {
          guest.held.push(whole);
          if (!waiting.includes(guest)) waiting.push(guest);
          if (!owner) next();
        }
        return;
      }
      if (whole.readInt32BE(4) === ENCRYPT) { socket.write('N'); return; }
      // Settings that a guest asks for at the start are ignored, as poolers are often told to do.
      const status = { server_version: version, server_encoding: 'UTF8', client_encoding: 'UTF8', standard_conforming_strings: 'on' };
      socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ...Object.entries(status).map((s) => message('S', text(...s))), message('K', Buffer.alloc(8)), message('Z', Buffer.from('I'))]));
    }, true));
  });
  await new Promise<void>((done) => { listener.listen(0, '127.0.0.1', done); });
  return {
    port: (listener.address() as AddressInfo).port,
    async close() {
      for (const g of guests) g.socket.destroy();
      server.destroy();
      await new Promise((done) => { listener.close(done); });
    },
  };
}
