/**
 * The only error type that may reach a user. `code` is stable and machine readable, `message` says
 * what happened, `hint` says what to do next.
 */
export class AdcraftError extends Error {
  constructor(code, message, { hint = null, retryable = false, status = null, details = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AdcraftError";
    this.code = code;
    this.hint = hint;
    this.retryable = retryable;
    this.status = status;
    this.details = details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      retryable: this.retryable,
      ...(this.status ? { status: this.status } : {}),
      ...(this.details && Object.keys(this.details).length > 0 ? { details: this.details } : {}),
    };
  }
}

/** Normalise anything thrown into an AdcraftError without leaking a stack trace. */
export function toAdcraftError(error) {
  if (error instanceof AdcraftError) return error;
  if (error?.name === "AbortError") {
    return new AdcraftError("cancelled", "The operation was cancelled.", { cause: error });
  }
  if (error?.name === "TimeoutError") {
    return new AdcraftError("timeout", "AdCraft did not answer in time.", { retryable: true, cause: error });
  }
  return new AdcraftError("internal_error", error?.message ? String(error.message) : "Unexpected failure.", {
    cause: error,
  });
}
