/** The product as a person uses it: a watched database behind the live page, or the command line. */
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Database } from '../../src/core/result.ts';
import { startPage } from '../../src/page/index.ts';
import { openPostgres } from '../../src/readers/postgres/index.ts';
import { openSqlite } from '../../src/readers/sqlite/index.ts';
import { startSession, TIMING, type Session } from '../../src/session/index.ts';
import { decoded } from './markup.ts';

const FAST: typeof TIMING = { ...TIMING, look: 20, retry: 100, quietWatch: 100, quiet: 100, patience: 500 };

export interface Watched {
  readonly address: string;
  readonly session: Session;
  /** How many readings were made. */
  reads(): number;
  page(): Promise<string>;
  /** Presses a button of the page, as the page itself does. */
  press(step: string, form?: Record<string, string>): Promise<Response>;
  /** Everything the page is sent while it is open, right now. */
  events(): Promise<string>;
  saveScreen(): Promise<SaveScreen>;
}

export async function watching(database: Database, use: (w: Watched) => Promise<void>): Promise<void> {
  const reader = database.kind === 'postgres' ? await openPostgres(database) : await openSqlite(database);
  let reads = 0;
  const session = startSession({ ...reader, read: (o) => { reads++; return reader.read(o); } }, FAST);
  const page = await startPage(session);
  const { origin } = new URL(page.address);
  try {
    await session.ready;
    const press: Watched['press'] = (step, form = {}) => fetch(page.address + step, { method: 'POST', headers: { origin }, body: new URLSearchParams(form), redirect: 'manual' });
    await use({
      address: page.address, session, press, reads: () => reads,
      page: async () => (await fetch(page.address)).text(),
      async events() {
        const stop = new AbortController();
        const { body } = await fetch(`${page.address}events`, { signal: stop.signal });
        const parts = body!.pipeThrough(new TextDecoderStream()).getReader();
        let all = '';
        // The first message holds every part of the page and ends with an empty line.
        while (!all.includes('\n\n')) all += (await parts.read()).value ?? '';
        stop.abort();
        return all;
      },
      saveScreen: async () => screenFrom(await (await fetch(`${page.address}save`)).text(), page.address),
    });
  } finally {
    session.close();
    await page.close();
    await reader.close();
  }
}

export interface SaveScreen {
  readonly html: string;
  readonly columns: readonly { readonly name: string; readonly tick: number }[];
  /** Ticks boxes, makes the preview, and saves. */
  save(ticks: readonly number[]): Promise<{ screen: string; preview: string; file: string; copy: string; copyFrame: string; headers: Headers }>;
}

function screenFrom(html: string, address: string): SaveScreen {
  const field = (page: string, name: string): string => new RegExp(`name="${name}" value="([^"]*)"`).exec(page)![1]!;
  const columns = [...html.matchAll(/name="column" value="(\d+)"[^>]*><span><span class="name"><bdi>([^<]*)/g)].map((m) => ({ tick: Number(m[1]), name: decoded(m[2]!) }));
  return {
    html, columns,
    async save(ticks) {
      const { origin } = new URL(address);
      const post = (step: string, page: string): Promise<Response> => fetch(address + step, {
        method: 'POST', headers: { origin }, body: new URLSearchParams([['screen', field(page, 'screen')], ['preview', field(page, 'preview')], ...ticks.map((t) => ['column', `${t}`])] as [string, string][]),
      });
      const screen = await (await post('save', html)).text();
      const preview = await (await fetch(`${address}preview-${field(screen, 'preview')}`)).text();
      const copyFrame = await (await fetch(`${address}preview-copy-${field(screen, 'preview')}`)).text();
      const saved = await post('file', screen);
      html = screen;
      return { screen, preview, copyFrame, copy: decoded(/<textarea[^>]*>([^]*?)<\/textarea>/.exec(screen)![1]!), file: await saved.text(), headers: saved.headers };
    },
  };
}

const MAIN = path.resolve(import.meta.dirname, '../../src/cli/main.ts');
export interface Ended { readonly code: number | null; readonly out: string; readonly err: string; readonly ms: number }

/** Runs `rowripple` without a terminal. It is killed after `limit`, and then its code is null. */
export async function rowripple(args: readonly string[], { cwd, env = {}, node = [], limit = 20_000 }: { cwd?: string; env?: Record<string, string>; node?: readonly string[]; limit?: number } = {}): Promise<Ended> {
  const began = performance.now();
  const child = spawn(process.execPath, [...node, MAIN, ...args], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: limit, killSignal: 'SIGKILL' });
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
  const code = await new Promise<number | null>((resolve) => { child.on('close', resolve); });
  return { code, out, err, ms: performance.now() - began };
}
