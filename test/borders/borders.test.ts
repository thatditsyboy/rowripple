// Keeps the parts of the code apart, so that every way of using RowRipple gives the same answer.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const SRC = path.resolve(import.meta.dirname, '../../src');

/** Which other parts, Node modules ('node') and packages each part may import. */
const MAY_IMPORT: Record<string, readonly string[]> = {
  core: [],
  privacy: ['core'],
  readers: ['core', 'node', 'pg'],
  session: ['core', 'readers', 'node'],
  outputs: ['core', 'privacy'],
  page: ['core', 'session', 'privacy', 'outputs', 'node'],
  cli: ['core', 'readers', 'session', 'outputs', 'page', 'node'],
};

export function violations(file: string, code: string): string[] {
  const part = file.split('/')[0]!;
  const allowed = MAY_IMPORT[part];
  if (!allowed) return [`${file}: "${part}" is not a known part`];
  const wrong: string[] = [];
  const imports = /\b(?:import|export)\s+(?:[^'"`;]*?\sfrom\s+)?['"]([^'"]+)['"]|\b(?:import|require)\s*\(\s*(['"`]?)([^)'"`]*)/g;
  for (const m of code.matchAll(imports)) {
    if (m[1] === undefined && !m[2]) { wrong.push(`${file}: an import must name its target directly`); continue; }
    const target = (m[1] ?? m[3])!;
    const to = target.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(file), target)).split('/')[0]!
      : target.startsWith('node:') ? 'node' : target.split('/')[0]!;
    if (to !== part && !allowed.includes(to)) wrong.push(`${file}: may not import ${target}`);
  }
  if (!allowed.includes('node') && /\b(?:process|fetch|WebSocket)\b\s*[.(]/.test(code)) wrong.push(`${file}: may not use the outside world`);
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
  ];
  for (const [file, code] of bad) assert.equal(violations(file, code).length, 1, `${file}: ${code}`);
  assert.deepEqual(violations('readers/postgres/a.ts', "import pg from 'pg'; import { x } from '../../core/result.ts'; import { y } from './b.ts';"), []);
});
