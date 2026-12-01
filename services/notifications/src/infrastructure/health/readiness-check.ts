/** Something the process cannot work without. `check()` rejects when it is not there. */
export abstract class ReadinessCheck {
  /** Its name in the answer and in the log: a closed set, never an address. */
  abstract readonly name: string;
  abstract check(): Promise<unknown>;
}

/** The checks of this process, as its entrypoint module lists them. */
export const READINESS_CHECKS = Symbol('READINESS_CHECKS');
