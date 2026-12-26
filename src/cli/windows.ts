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
  const file = folders.flatMap((f) => (hasEnding ? [''] : endings).map((e) => (f ? path.win32.join(f, name + e) : path.win32.normalize(name + e)))).find(exists);
  if (!file || !/\.(cmd|bat)$/i.test(file)) return null;
  // The small scripts that npm makes hand their arguments on, so cmd.exe reads those twice.
  const isShim = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);
  const line = [plain(file), ...args.map((a) => (isShim ? plain(quoted(a)) : quoted(a)))].join(' ');
  return { file: env['ComSpec'] || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

/** Takes the special meaning from every sign that cmd.exe knows. */
const plain = (text: string): string => text.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&');
/** One argument, first as programs on Windows read it, then as cmd.exe does. */
const quoted = (arg: string): string => plain(`"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`);
