import { statSync } from 'node:fs';
import path from 'node:path';

type Env = Readonly<Record<string, string | undefined>>;
export interface Start { readonly file: string; readonly args: readonly string[]; readonly verbatim: boolean }

const isFile = (file: string): boolean => { try { return statSync(file).isFile(); } catch { return false; } };

/**
 * On Windows, commands such as npm are scripts (npm.cmd), which only cmd.exe can start. Returns how to start
 * one, or null if the command is an ordinary program or was not found. Never looks in the current folder for
 * a bare name, where a file called npm.cmd could be waiting.
 */
export function startOfScript(name: string, args: readonly string[], env: Env = process.env, exists = isFile): Start | null {
  const endings = (env['PATHEXT'] || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasEnding = endings.some((e) => name.toLowerCase().endsWith(e.toLowerCase()));
  const folders = /[\\/]/.test(name) ? [''] : (env['PATH'] ?? '').split(';').map((f) => f.replace(/^"(.*)"$/, '$1')).filter((f) => path.win32.isAbsolute(f));
  const file = folders.flatMap((f) => (hasEnding ? [''] : endings).map((e) => (f ? path.win32.join(f, name + e) : inPlace(name + e)))).find(exists);
  if (!file || !/\.(cmd|bat)$/i.test(file)) return null;
  // Nothing can keep a new line apart from the end of the command.
  if (args.some((a) => /[\r\n]/.test(a))) throw new Error('On Windows, a script such as npm can\'t be given an argument with a line break. Leave the line break out, or start the program behind the script yourself.');
  // cmd.exe reads the arguments of a script twice: here, and where the script hands them on.
  const line = [plain(file), ...args.map((a) => plain(quoted(a)))].join(' ');
  return { file: env['ComSpec'] || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

/** Tidy, but never a bare name, which cmd.exe would look for elsewhere too. */
const inPlace = (file: string): string => { const tidy = path.win32.normalize(file); return /[\\/]/.test(tidy) ? tidy : `.\\${tidy}`; };

/** Takes the special meaning from every sign that cmd.exe knows. */
const plain = (text: string): string => text.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&');
/** One argument, first as programs on Windows read it, then as cmd.exe does. */
const quoted = (arg: string): string => plain(`"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`);
