#!/usr/bin/env node
// An old Node must be able to read this file. Everything newer is loaded only after the check.
import { downloadProblem, nodeProblem } from './messages/node.ts';

function stop(sentence: string): void {
  process.stderr.write(sentence + '\n');
  process.exitCode = process.argv[2] === 'run' ? 70 : 1;
}

const problem = nodeProblem(process.versions.node);
if (problem !== null) stop(problem);
else {
  import('./program.ts').then(({ program }) => program(process.argv.slice(2))).then((code) => { process.exitCode = code; }).catch((e) => {
    const sentence = downloadProblem(e, process.argv[1] || '');
    if (sentence === null) throw e;
    stop(sentence);
  });
}
