import type { NotCheckedCode } from '../../core/result.ts';

/** Why one table could not be read. The rest of the reading goes on. */
export class Obstacle extends Error {
  readonly code: NotCheckedCode;
  constructor(code: NotCheckedCode, reason: string) { super(reason); this.code = code; }
}
/** Worth a new reading from the start, a few times. */
export class ReadAgain extends Obstacle {}
