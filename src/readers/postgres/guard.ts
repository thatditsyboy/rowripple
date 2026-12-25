/** Postgres's letter for a message that holds one row. */
const ROW = 'D'.charCodeAt(0);
/** One letter for the kind and four bytes for the length, which counts itself but not the letter. */
const HEADER = 5;

/** What the driver needs from the stream it reads. */
export interface Source { on(event: string, listener: (chunk: Buffer) => void): unknown }

/**
 * Stands between the socket and the driver, which would keep a whole answer in memory before anyone can
 * look at its size. Rows past the limit are thrown away as they arrive. Every other message passes, so the
 * connection stays usable and only the table that was too large is given up.
 */
export class RowGuard {
  #left = Infinity;
  #largestRow = Infinity;
  #header: Buffer = Buffer.alloc(0);
  #toCome = 0;
  #dropping = false;
  /** Which limit made it throw rows away since the last call of `allow`, if any. The answer is then incomplete. */
  exceeded: 'row' | 'total' | null = null;

  /** Sets the limits for the next answer, in bytes. */
  allow(total: number, largestRow: number): void {
    this.#left = total;
    this.#largestRow = largestRow;
    this.exceeded = null;
  }

  watch(stream: Source): Source {
    return {
      on: (event, listener) => stream.on(event, event !== 'data' ? listener : (chunk) => { for (const part of this.filter(chunk)) listener(part); }),
    };
  }

  /** The parts of `chunk` that may pass, in order. A message can span many chunks, and a chunk many messages. */
  filter(chunk: Buffer): Buffer[] {
    const passed: Buffer[] = [];
    let from = 0; // start of the part that passes but is not in `passed` yet
    let at = 0;
    const flush = (): void => { if (at > from) passed.push(chunk.subarray(from, at)); };
    while (at < chunk.length) {
      if (this.#toCome > 0) {
        const n = Math.min(this.#toCome, chunk.length - at);
        this.#toCome -= n;
        at += n;
        if (this.#dropping) from = at;
        continue;
      }
      const started = this.#header.length;
      const header = started === 0 && chunk.length - at >= HEADER ? chunk.subarray(at, at + HEADER) : Buffer.concat([this.#header, chunk.subarray(at, at + HEADER - started)]);
      const end = at + header.length - started;
      if (header.length < HEADER) { flush(); this.#header = header; return passed; }
      this.#header = Buffer.alloc(0);
      this.#toCome = header.readUInt32BE(1) - 4;
      this.#dropping = header[0] === ROW && !this.#fits(this.#toCome);
      if (this.#dropping) { flush(); from = end; } else if (started > 0) { passed.push(header); from = end; }
      at = end;
    }
    flush();
    return passed;
  }

  #fits(size: number): boolean {
    this.#left -= size;
    this.exceeded ??= size > this.#largestRow ? 'row' : this.#left < 0 ? 'total' : null;
    return this.exceeded === null;
  }
}
