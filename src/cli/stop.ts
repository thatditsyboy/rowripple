const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
/** Milliseconds. npx passes Ctrl+C on, so one press arrives twice. */
const ONE_PRESS = 1000;

/** Resolves at Ctrl+C. A second press, a moment later, ends the program at once, should closing ever hang. */
export function whenStopped(): Promise<'stopped'> {
  return new Promise((resolve) => {
    let isFirst = true;
    const onSignal = (): void => {
      if (!isFirst) return;
      isFirst = false;
      setTimeout(() => { for (const signal of SIGNALS) process.removeListener(signal, onSignal); }, ONE_PRESS).unref();
      resolve('stopped');
    };
    for (const signal of SIGNALS) process.on(signal, onSignal);
  });
}

/**
 * Before Ctrl+Z pauses the program, `letGo` drops its connections: a paused reading would keep its lock, and so hold
 * up a migration, until somebody resumes it. Returns a function that ends this.
 */
export function letGoWhenPaused(letGo: () => void): () => void {
  if (process.platform === 'win32') return () => {};
  const onPause = (): void => {
    letGo();
    // A moment for the connections to close. SIGSTOP can't be caught, so this doesn't call itself.
    setTimeout(() => process.kill(process.pid, 'SIGSTOP'), 50);
  };
  process.on('SIGTSTP', onPause);
  return () => { process.removeListener('SIGTSTP', onPause); };
}
