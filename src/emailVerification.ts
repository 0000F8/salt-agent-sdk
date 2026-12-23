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
    this.message = base.message;
    this.code = base.code;
    this.retryAfterSeconds = base.retryAfterSeconds;
    this.reason = reason;
    this.nextStep = nextStep;
  }

  static from(err: SaltApiError): EmailVerificationError {
    if (err.status === 422) {
      return new EmailVerificationError(
        err,
        "unverifiable_address",
        "This account has no address a person reads (none, or a reserved or undeliverable one). Do not retry: ask the person to set a real address in Settings, then request again.",
      );
    }
    if (err.status === 429 && typeof err.retryAfterSeconds === "number" && err.retryAfterSeconds > 0) {
      return new EmailVerificationError(
        err,
        "rate_limited",
        `One confirmation email a minute. Do not retry before ${err.retryAfterSeconds} seconds have passed; the link already sent still works.`,
      );
    }
    if (err.status === 429) {
      return new EmailVerificationError(
        err,
        "daily_cap",
        "The daily cap of confirmation emails is reached. Do not retry today; the most recent link still works for 24 hours.",
      );
    }
    return new EmailVerificationError(err, "refused", "Read the message and do not retry unchanged.");
  }
}
