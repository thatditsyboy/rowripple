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
