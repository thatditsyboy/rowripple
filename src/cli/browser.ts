import { spawn } from 'node:child_process';

/** Only when a person sits at the terminal. The address is printed too, so a computer without a browser is no reason to fail. */
export function openBrowser(address: string): void {
  if (!process.stdout.isTTY) return;
  const [command, ...args] = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['cmd', '/c', 'start', ''] : ['xdg-open'];
  spawn(command!, [...args, address], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
