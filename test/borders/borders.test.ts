// Keeps the parts of the code apart, so that every way of using RowRipple gives the same answer.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const SRC = path.resolve(import.meta.dirname, '../../src');

/**
 * Which other parts, Node modules ('node') and packages each part may import. The longest matching
 * name wins. Whatever can be saved or shared may see only what `privacy` lets through.
 */
const MAY_IMPORT: Record<string, readonly string[]> = {
  core: [],
  privacy: ['core'],
  readers: ['core', 'node', 'pg'],
  session: ['core', 'readers', 'node'],
  'outputs/terminal': ['core'],
  'outputs/json': ['core'],
  'outputs/html': ['privacy'],
  'outputs/markdown': ['privacy'],
  page: ['core', 'session', 'privacy', 'outputs', 'page/save', 'node'],
  'page/save': ['privacy', 'outputs', 'node'],
  demo: ['node'],
  cli: ['core', 'readers', 'session', 'outputs', 'page', 'demo', 'node'],
};

const partOf = (file: string): string | undefined =>
  Object.keys(MAY_IMPORT).filter((p) => file === `${p}.ts` || file.startsWith(`${p}/`)).sort((a, b) => b.length - a.length)[0];

/** Blanks out comments, and text too when asked, without being fooled by one inside the other. */
function strip(code: string, text: boolean): string {
  return code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, (m) => {
    if (m.startsWith('/')) return ' ';
    if (!text) return m;
    return m.startsWith('`') ? [...m.matchAll(/\$\{([^}]*)\}/g)].map((x) => `(${x[1]})`).join(' ') : "''";
  });
}

export function violations(file: string, code: string): string[] {
  const part = partOf(file);
  if (!part) return [`${file}: this folder is not in the list of parts`];
  const allowed = MAY_IMPORT[part]!;
  const wrong: string[] = [];
  const imports = /\b(?:import|export)\b\s*(?:[^'"`;()]*?\bfrom\s*)?['"]([^'"]+)['"]|\b(?:import|require)\s*\(\s*(['"`]?)([^)'"`]*)/g;
  for (const m of strip(code, false).matchAll(imports)) {
    if (m[1] === undefined && !m[2]) { wrong.push(`${file}: an import must name its target directly`); continue; }
    const target = (m[1] ?? m[3])!;
    const own = target.startsWith('.');
    const to = own ? partOf(path.posix.join(path.posix.dirname(file), target)) ?? target
      : target.startsWith('node:') ? 'node' : target.split('/')[0]!;
    if (to === 'privacy' && part !== 'privacy' && !target.endsWith('/privacy/index.ts')) { wrong.push(`${file}: may use privacy only through its index.ts`); continue; }
    if (to !== part && !allowed.includes(to) && !(own && allowed.includes(to.split('/')[0]!))) wrong.push(`${file}: may not import ${target}`);
  }
  if (!allowed.includes('node')) {
    const used = strip(code, true).match(/(?<![\w$]|(?<!\.\.)\.\s*)(?:process|fetch|WebSocket|EventSource|global|globalThis)\b/);
    if (used) wrong.push(`${file}: may not use ${used[0]}`);
  }
  return wrong;
}

test('no part of the code reaches where it should not', () => {
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).map((f) => f.split(path.sep).join('/')).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  assert.ok(files.length > 0, 'no source files were found');
  assert.deepEqual(files.flatMap((f) => violations(f, readFileSync(path.join(SRC, f), 'utf8'))), []);
});

test('the check itself catches forbidden imports', () => {
  const bad: [string, string][] = [
    ['core/a.ts', "import fs from 'node:fs';"], ['core/a.ts', "import type { X } from '../readers/x.ts';"],
    ['page/a.ts', "import pg from 'pg';"], ['outputs/html/a.ts', "export { x } from '../../readers/x.ts';"],
    ['privacy/a.ts', "await import('node:net');"], ['page/a.ts', 'await import(name);'],
    ['core/a.ts', "import {\n  a,\n} from 'pg';"], ['core/a.ts', "import 'node:fs';"], ['core/a.ts', "fetch('x');"], ['extra/a.ts', ''],
    ['core/a.ts', "import {\n  Pool, // the driver's pool\n} from 'pg';"], ['page/a.ts', "import {\n  x, // one; two\n} from '../readers/x.ts';"],
    ['core/a.ts', "import{Pool}from'pg'"], ['core/a.ts', 'const { env } = process;'], ['core/a.ts', "process['env'];"], ['privacy/a.ts', 'const get = fetch; get();'],
    ['privacy/a.ts', "new EventSource('/x');"], ['core/a.ts', "const a = 'http://x'; fetch(a);"],
    ['outputs/html/a.ts', "import type { Result } from '../../core/result.ts';"], ['outputs/markdown/a.ts', "import { x } from '../json/x.ts';"],
    ['core/a.ts', 'const a = { ...process.env };'], ['core/a.ts', 'const get = given ? fetch : null;'], ['core/a.ts', "global.fetch('x');"],
    ['core/a.ts', "const a = `http://x`; fetch(a);"], ['core/a.ts', 'const a = `${process.pid}`;'],
    ['outputs/html/a.ts', "import { seal } from '../../privacy/saved.ts';"],
    ['page/save/a.ts', "import type { Result } from '../../core/result.ts';"], ['outputs/a.ts', ''],
  ];
  for (const [file, code] of bad) assert.equal(violations(file, code).length, 1, `${file}: ${code}`);
  assert.deepEqual(violations('readers/postgres/a.ts', "import pg from 'pg'; import { x } from '../../core/result.ts'; import { y } from './b.ts';"), []);
  const fine: [string, string][] = [
    ['core/a.ts', "// don't fetch, and never import 'pg'\nconst a = 'process';"], ['core/a.ts', "a.process; a?.fetch; const b = `never fetch // this`;"],
    ['outputs/html/a.ts', "import type { SavedResult } from '../../privacy/index.ts';"], ['page/a.ts', "import { save } from './save/a.ts';"],
    ['page/save/a.ts', "import { html } from '../../outputs/html/a.ts';"],
  ];
  for (const [file, code] of fine) assert.deepEqual(violations(file, code), [], `${file}: ${code}`);
});
