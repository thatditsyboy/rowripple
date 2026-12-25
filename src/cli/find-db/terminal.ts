import readline from 'node:readline';
import { Writable } from 'node:stream';

export interface Terminal {
  /** False if nobody is there to answer. */
  readonly interactive: boolean;
  write(text: string): void;
  /** Null if the user leaves without an answer. `hidden` keeps the typed text off the screen. */
  ask(question: string, hidden: boolean): Promise<string | null>;
}

/** Uses the error stream, because the normal one can carry a result for another program. */
export const terminal: Terminal = {
  interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  write: (text) => { process.stderr.write(text); },
  ask: (question, hidden) => new Promise((resolve) => {
    // Editing redraws the last line, so readline itself must know the question.
    const lastLine = hidden ? question.length : question.lastIndexOf('\n') + 1;
    process.stderr.write(question.slice(0, lastLine));
    const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
    const lines = readline.createInterface({ input: process.stdin, output: hidden ? nowhere : process.stderr, terminal: true, historySize: 0, prompt: question.slice(lastLine) });
    let answer: string | null = null;
    // Ctrl+C and Ctrl+D close it without a line.
    lines.once('line', (line) => { answer = line; lines.close(); });
    lines.once('close', () => {
      if (hidden || answer === null) process.stderr.write('\n');
      resolve(answer);
    });
    lines.prompt();
  }),
};
