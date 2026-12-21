/** Stable error codes. Codes may be added but never renamed or renumbered: they are public API. */
export const EXIT_CODES = {
  INTERNAL: 1,
  COMMAND_FAILED: 1,
  USAGE: 2,
  CONFIG_INVALID: 3,
  CONFIG_UNREADABLE: 3,
  SDK_HOME_UNSET: 3,
  UNKNOWN_INSTANCE: 3,
  UNKNOWN_SDK: 3,
  SDK_NOT_SELECTED: 3,
  UNKNOWN_MODULE: 3,
  UNKNOWN_ENVIRONMENT: 3,
  UNKNOWN_CONTENT_SET: 3,
  JAVA_NOT_FOUND: 4,
  MAVEN_NOT_FOUND: 4,
  NOT_INSTALLED: 4,
  NOT_FOUND: 4,
  INSUFFICIENT_DISK: 4,
  NO_PROJECT: 4,
  INVALID_ARCHIVE: 4,
  PORT_IN_USE: 5,
  ALREADY_RUNNING: 5,
  NOT_RUNNING: 5,
  NOT_MANAGED: 5,
  ALREADY_EXISTS: 5,
  LOCKED: 5,
  CONFIRMATION_REQUIRED: 5,
  CONFIRM_ENV_MISMATCH: 5,
  READ_ONLY_ENVIRONMENT: 5,
  ENVIRONMENT_UNTRUSTED: 5,
  IMMUTABLE_CONTENT: 5,
  LIMIT_EXCEEDED: 5,
  TIMEOUT: 6,
  CANCELLED: 6,
  STARTUP_FAILED: 6,
  AUTH_REQUIRED: 7,
  AUTH_FAILED: 7,
  AUTH_EXPIRED: 7,
  REMOTE_ERROR: 7,
  UNREACHABLE: 7,
} as const;

export type ErrorCode = keyof typeof EXIT_CODES;

export interface ErrorInit {
  /** What the caller should do next (a command to run or a setting to change). */
  hint?: string;
  /** Structured context, safe to serialise. Never put secrets here. */
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class AemError extends Error {
  override readonly name = "AemError";
  readonly code: ErrorCode;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, init: ErrorInit = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.code = code;
    this.hint = init.hint;
    this.details = init.details;
  }

  get exitCode(): number {
    return EXIT_CODES[this.code];
  }

  toJSON(): SerializedError {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export interface SerializedError {
  code: ErrorCode;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

/** Normalises anything thrown into an AemError. Unknown errors become INTERNAL. */
export function toAemError(e: unknown): AemError {
  if (e instanceof AemError) {
    return e;
  }
  if (e instanceof Error && e.name === "AbortError") {
    return new AemError("CANCELLED", "Operation cancelled.", { cause: e });
  }
  const msg = e instanceof Error ? e.message : String(e);
  return new AemError("INTERNAL", msg, { cause: e });
}
