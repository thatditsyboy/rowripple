/**
 * The sentence to show for an error. Our own errors already say what happened and what to do next.
 * Those of Node and its packages don't, and may repeat a path or an address, so only their code is shown.
 */
export function sentenceFor(e: unknown): string {
  const { code, syscall } = (e ?? {}) as { code?: unknown; syscall?: unknown };
  const isOurs = e instanceof Error && e.name === 'Error' && code === undefined;
  // A table's name can hold characters that steer a terminal.
  if (isOurs) return e.message.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?');
  const known = typeof code === 'string' && /^\w{1,40}$/.test(code) ? code : undefined;
  if (syscall === 'listen') return `RowRipple could not open its page on this computer (${known ?? 'unknown error'}). A firewall or a sandbox may forbid it. Allow programs to listen on 127.0.0.1, then try again.`;
  if (syscall === 'mkdtemp' && known !== 'ENOSPC') return `RowRipple could not write to the temporary folder of this computer (${known ?? 'unknown error'}). Check that the folder in TMPDIR exists and that you may write there.`;
  if (known === 'ENOSPC') return 'The disk is full. Make some room, then try again.';
  if (known === 'EMFILE' || known === 'ENFILE') return 'Too many files are open on this computer. Close some programs, then try again.';
  return `RowRipple made a mistake and had to stop (${known ?? (e instanceof Error ? e.name : 'unknown error')}). Please report this with the command you used: https://github.com/thatditsyboy/rowripple/issues`;
}

/** Why the command after `--` did not start. The shell would have guessed at some of these; RowRipple uses none. */
export function whyNotStarted(name: string, code: string | undefined): string {
  switch (code) {
    case 'ENOENT': return `The command "${name}" was not found. RowRipple starts it without a shell. For shell syntax use: -- sh -c "..."`;
    case 'ENOEXEC': return `"${name}" could not be started, because the system doesn't know which program should run it. A script needs a first line such as #!/bin/sh. Or name the program yourself: -- sh ${/^[\w./-]+$/.test(name) ? name : 'SCRIPT'}`;
    case 'EACCES': return `"${name}" could not be started, because it is not marked as a program, or you may not run it. For a script, name its program: -- sh ${/^[\w./-]+$/.test(name) ? name : 'SCRIPT'}`;
    default: return `The command "${name}" could not be started${code && /^\w{1,40}$/.test(code) ? ` (${code})` : ''}. Check that it runs without RowRipple.`;
  }
}
