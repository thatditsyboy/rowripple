import readline from 'node:readline';
import { Writable } from 'node:stream';

export interface Terminal {
  /** False if nobody is there to answer. */
  readonly interactive: boolean;
  write(text: string): void;
  /** From here on, typed text is neither shown nor kept, until a question asks for it. */
  takeKeyboard(): void;
  releaseKeyboard(): void;
  /** Null if the user leaves without an answer. `hidden` keeps the typed text off the screen. */
  ask(question: string, hidden: boolean): Promise<string | null>;
}

type Keyboard = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(on: boolean): unknown };
type Screen = NodeJS.WritableStream & { isTTY?: boolean };

/** Long enough for keys typed earlier to arrive, and longer than the gap between repeats of a held key. */
const QUIET_MS = 100;

export function terminalOn(keyboard: Keyboard, screen: Screen): Terminal {
  const setRaw = (on: boolean): void => { if (keyboard.isTTY) keyboard.setRawMode?.(on); };

  /** Throws away what was typed before the question. False if Ctrl+C or Ctrl+D was among it. */
  const untilQuiet = (): Promise<boolean> => new Promise((resolve) => {
    let stay = true;
    const finish = (): void => { clearTimeout(timer); keyboard.removeListener('data', drop); keyboard.removeListener('end', leave); resolve(stay); };
    const leave = (): void => { stay = false; finish(); };
    const drop = (typed: Buffer | string): void => {
      if (/[\x03\x04]/.test(String(typed))) leave();
      else timer.refresh();
    };
    const timer = setTimeout(finish, QUIET_MS);
    keyboard.on('data', drop).once('end', leave);
    keyboard.resume();
  });

  return {
    interactive: Boolean(keyboard.isTTY && screen.isTTY),
    write: (text) => { screen.write(text); },
    takeKeyboard: () => setRaw(true),
    releaseKeyboard: () => {
      setRaw(false);
      keyboard.pause(); // an open keyboard would keep the program running
    },
    async ask(question, hidden) {
      setRaw(true); // the question before this one has given the keyboard back
      if (!(await untilQuiet())) return null;
      return new Promise((resolve) => {
        // Editing redraws the last line, so readline itself must know the question.
        const lastLine = hidden ? question.length : question.lastIndexOf('\n') + 1;
        screen.write(question.slice(0, lastLine));
        const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
        const lines = readline.createInterface({ input: keyboard, output: hidden ? nowhere : screen, terminal: true, historySize: 0, prompt: question.slice(lastLine) });
        let answer: string | null = null;
        // Ctrl+C and Ctrl+D close it without a line.
        lines.once('line', (line) => { answer = line; lines.close(); });
        lines.once('close', () => {
          if (hidden || answer === null) screen.write('\n');
          resolve(answer);
        });
        lines.prompt();
      });
    },
  };
}

/** Uses the error stream, because the normal one can carry a result for another program. */
export const terminal: Terminal = terminalOn(process.stdin, process.stderr);
