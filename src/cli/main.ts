#!/usr/bin/env node
// An old Node must be able to read this file. Everything newer is loaded only after the check.
import { nodeProblem } from './messages/node.ts';

const problem = nodeProblem(process.versions.node);
if (problem === null) {
  import('./program.ts').then(({ program }) => program(process.argv.slice(2))).then((code) => { process.exitCode = code; });
} else {
  process.stderr.write(problem + '\n');
  process.exitCode = process.argv[2] === 'run' ? 70 : 1;
}
