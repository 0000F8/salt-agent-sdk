import { SaltApiError } from "./apiError.js";
import type { EmailVerificationFailure } from "./notificationSettings.js";

/** A refused `POST /api/v1/account/verify_email`. Still a `SaltApiError` (status, body, code, retryAfterSeconds), plus what it
 *  means (`reason`) and what to do next (`nextStep`). */
export class EmailVerificationError extends SaltApiError {
  reason: EmailVerificationFailure;
  nextStep: string;

  constructor(base: SaltApiError, reason: EmailVerificationFailure, nextStep: string) {
    super("POST", "/api/v1/account/verify_email", base.status, base.body);
    this.name = "EmailVerificationError";
    this.message = `${base.message} Next: ${nextStep}`;
    this.code = base.code;
    this.retryAfterSeconds = base.retryAfterSeconds;
    this.reason = reason;
    this.nextStep = nextStep;
  }

  /** Branches on the server's `code` (`unverifiable_address`, `resend_too_soon` with integer `retry_after`, `daily_cap`); an older
   *  server sends no code, so then the status and a positive Retry-After header decide. */
  static from(err: SaltApiError): EmailVerificationError {
    const body = (err.body && typeof err.body === "object" ? err.body : {}) as { retry_after?: unknown };
    const wait = typeof body.retry_after === "number" && body.retry_after > 0 ? body.retry_after : err.retryAfterSeconds;
    const unverifiable = () =>
      new EmailVerificationError(
        err,
        "unverifiable_address",
        "This account has no address a person reads (none, or a reserved or undeliverable one). Do not retry: ask the person to set a real address in Settings, then request again.",
      );
    const tooSoon = () => {
      if (typeof wait === "number" && wait > 0) err.retryAfterSeconds = wait;
      return new EmailVerificationError(
        err,
        "rate_limited",
        typeof wait === "number" && wait > 0
          ? `One confirmation email a minute. Do not retry before ${wait} seconds have passed; the link already sent still works.`
          : "One confirmation email a minute. Wait a minute before retrying; the link already sent still works.",
      );
    };
    const daily = () =>
      new EmailVerificationError(err, "daily_cap", "The daily cap of confirmation emails is reached. Do not retry today; the most recent link still works for 24 hours.");
    const pending = () =>
      new EmailVerificationError(
        err,
        "email_change_pending",
        "An email change to a different address is in flight, so nothing was sent. Finish the change (click the link sent to the new address) or cancel it first, then request again.",
      );
    if (err.code === "email_change_pending" || err.status === 409) return pending();
    if (err.code === "unverifiable_address") return unverifiable();
    if (err.code === "resend_too_soon") return tooSoon();
    if (err.code === "daily_cap") return daily();
    if (err.status === 422) return unverifiable();
    if (err.status === 429) return typeof wait === "number" && wait > 0 ? tooSoon() : daily();
    return new EmailVerificationError(err, "refused", "Read the message and do not retry unchanged.");
  }
}
