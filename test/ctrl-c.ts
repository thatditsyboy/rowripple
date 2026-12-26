/**
 * Presses Ctrl+C in the console of another program.
 *
 * On Windows, `kill('SIGINT')` ends a program at once, which says nothing about Ctrl+C. The real thing goes
 * to everybody who shares a console. So the program gets a hidden console of its own (`OWN_CONSOLE`), and a
 * helper joins that console and presses the keys there.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

const WINDOWS = process.platform === 'win32';
/** For `spawn`. All of the program's input and output must be pipes, or Windows gives it our console. */
export const OWN_CONSOLE = { windowsHide: true } as const;

const HELPER = (pid: number): string => `$ErrorActionPreference = 'Stop'
Add-Type -Namespace Win -Name Console -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint ctrl, uint group);
'@
[void][Win.Console]::FreeConsole()
if (-not [Win.Console]::AttachConsole(${pid})) { exit 11 }
[void][Win.Console]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
if (-not [Win.Console]::GenerateConsoleCtrlEvent(0, 0)) { exit 12 }
Start-Sleep -Milliseconds 200
exit 0`;

export function pressCtrlC(child: ChildProcess): void {
  if (!WINDOWS) { child.kill('SIGINT'); return; }
  const { status, stderr } = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(HELPER(child.pid!), 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (status !== 0) throw new Error(`Ctrl+C could not be pressed (${status}). ${stderr}`);
}

/** False if Ctrl+C can be pressed here, or the reason to skip a test of it. Tried on a program that is known to answer. */
export const NO_CTRL_C: string | false = WINDOWS && await whyNot();

async function whyNot(): Promise<string | false> {
  const child = spawn(process.execPath, ['-e', "process.on('SIGINT', () => { console.log('heard'); process.exit(7); }); console.log('ready'); setTimeout(() => {}, 20000)"], { ...OWN_CONSOLE, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    await once(child.stdout, 'data');
    const ended = once(child, 'exit');
    pressCtrlC(child);
    const [code] = await Promise.race([ended, new Promise<[string]>((resolve) => { setTimeout(() => resolve(['no answer']), 5000).unref(); })]);
    return code === 7 ? false : `Ctrl+C can't be pressed from a program on this machine (${code})`;
  } catch (e) {
    return `Ctrl+C can't be pressed from a program on this machine: ${(e as Error).message.split('\n')[0]}`;
  } finally { child.kill('SIGKILL'); }
}
