/**
 * Typed errors.
 *
 * Every way a run can end without a result has a code, because a mobile app has
 * to branch on it: "retry" for a provider blip, "show the user an error" for
 * invalid args, "do not retry, money may have moved" for indeterminate.
 */

export type ErrorCode =
  | "budget_exceeded"
  | "max_steps"
  | "tool_args_invalid"
  | "tool_timeout"
  | "tool_failed"
  | "tool_indeterminate"
  | "provider_error"
  | "media_unsupported"
  | "media_invalid"
  | "media_too_large"
  | "media_provider_error"
  | "app_context_invalid"
  | "schema_unsupported"
  | "aborted"
  | "store_error"
  | "config_invalid"
  /** The deployment disabled this app; do not retry, ask the operator. */
  | "app_disabled"
  /** The answer did not satisfy `contract`, even after the one repair. */
  | "contract_invalid";

export class HarnessError extends Error {
  readonly code: ErrorCode;
  readonly detail: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, detail: Record<string, unknown> = {}, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HarnessError";
    this.code = code;
    this.detail = detail;
  }
}

export function isHarnessError(e: unknown): e is HarnessError {
  return e instanceof HarnessError;
}

/** True when retrying the same run could plausibly produce a different outcome. */
export function isRetryable(e: unknown): boolean {
  return (
    isHarnessError(e) &&
    (e.code === "provider_error" ||
      e.code === "tool_timeout" ||
      e.code === "store_error" ||
      // A media provider's own status decides; the code just says "not our bug".
      e.code === "media_provider_error")
  );
}
