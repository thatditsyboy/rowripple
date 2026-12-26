import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

type Env = Readonly<Record<string, string | undefined>>;
export interface Start { readonly file: string; readonly args: readonly string[]; readonly verbatim: boolean }

const isFile = (file: string): boolean => { try { return statSync(file).isFile(); } catch { return false; } };

/**
 * On Windows, commands such as npm are scripts (npm.cmd), which only cmd.exe can start. Returns how to start
 * one, or null if the command is an ordinary program or was not found. Never looks in the current folder for
 * a bare name, where a file called npm.cmd could be waiting.
 */
export function startOfScript(name: string, args: readonly string[], env: Env = process.env, exists = isFile, textOf = contents): Start | null {
  const endings = (env['PATHEXT'] || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasEnding = endings.some((e) => name.toLowerCase().endsWith(e.toLowerCase()));
  const folders = /[\\/]/.test(name) ? [''] : (env['PATH'] ?? '').split(';').map((f) => f.replace(/^"(.*)"$/, '$1')).filter((f) => path.win32.isAbsolute(f));
  const file = folders.flatMap((f) => (hasEnding ? [''] : endings).map((e) => (f ? path.win32.join(f, name + e) : inPlace(name + e)))).find(exists);
  if (!file || !/\.(cmd|bat)$/i.test(file)) return null;
  // Nothing can keep a new line apart from the end of the command.
  if (args.some((a) => /[\r\n]/.test(a))) throw new Error('On Windows, a script such as npm can\'t be given an argument with a line break. Leave the line break out, or start the program behind the script yourself.');
  // cmd.exe reads the arguments of a script twice: here, and where the script hands them on. A script that
  // stores them or calls another one reads them more often, and then no way of writing them is safe.
  if (args.some((a) => /[&|<>^%]/.test(a)) && READS_AGAIN.test(textOf(file) ?? 'set %*')) throw new Error('This script handles its arguments in a way that could run part of them as a command. RowRipple can\'t give it an argument with one of & | < > ^ %. Start the program behind the script yourself.');
  // Harmless ones go as they are, because a script may compare them.
  const line = [plain(file), ...args.map((a) => (/^[\w.\/\\:@+-]+$/.test(a) ? a : noVariable(quoted(a))))].join(' ');
  return { file: env['ComSpec'] || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

const READS_AGAIN = /^.*(?:\b(?:set|call|start)\s|(?:\bcmd(?:\.exe)?|%comspec%)"?\s+\/).*%(?:\*|~?[a-z]*[1-9])/im;
const contents = (file: string): string | null => { try { return readFileSync(file, 'latin1'); } catch { return null; } };

/** Tidy, but never a bare name, which cmd.exe would look for elsewhere too. */
const inPlace = (file: string): string => { const tidy = path.win32.normalize(file); return /[\\/]/.test(tidy) ? tidy : `.\\${tidy}`; };

/** Takes the special meaning from every sign that cmd.exe knows. */
const plain = (text: string): string => text.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&');
/** Also keeps %NAME:a=b% from being replaced. In the name of a file there is always just one colon, which must stay. */
const noVariable = (text: string): string => plain(text).replace(/[:=]/g, '^$&');
/** One argument, first as programs on Windows read it, then as cmd.exe does. */
const quoted = (arg: string): string => noVariable(`"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`);
