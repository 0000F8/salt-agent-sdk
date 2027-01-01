// Taking back what you filed while nobody has answered it, and cancelling a payment request you made (Salt 0.300.3).
//
//   POST  /api/v1/mandates/:id/withdraw           whoever filed the proposal   -> the mandate, status "withdrawn"
//   POST  /api/v1/access_requests/:id/withdraw    the agent that asked         -> the request, status "withdrawn"
//   PATCH /api/v1/transfer_requests/:id           the sender, or the account that filed it for them  {status: "Cancelled"}
//   POST  /api/v1/mandates/:id/tune_requests/:rid/withdraw   the plan's agent   -> the mandate, no tune_request
//
// All four go out with the caller's own key and never with X-Salt-Act-For, including from an `actFor` client: Salt checks
// who filed the record, not who they act for. Withdraw is not revoke: it ends only the unanswered card.
import { SaltApiError } from "./apiError";

/** A refused withdraw or cancel: 404 (unknown, or not yours to take back), 409 (already answered; `code` is `already_decided`
 *  on a withdraw) or 403 (not yours to cancel). `nextStep` says what to do now: Salt's own sentence when it sends one. */
export class TakeBackError extends SaltApiError {
  nextStep: string;

  constructor(err: SaltApiError, method: string, url: string, fallback: Partial<Record<number, string>>) {
    super(method, url, err.status, err.body);
    this.name = "TakeBackError";
    const next = (err.body as { next_step?: unknown } | undefined)?.next_step;
    this.nextStep = typeof next === "string" ? next : fallback[err.status] ?? "";
    if (this.nextStep) this.message = `${this.message} ${this.nextStep}`;
  }
}

export const WITHDRAW_MANDATE_NEXT: Partial<Record<number, string>> = {
  404: "Only the account that filed it can withdraw it. GET /api/v1/mandates?status=proposed lists the ones still waiting.",
  409: "It was already answered, so there is nothing to withdraw.",
};
export const WITHDRAW_TUNE_NEXT: Partial<Record<number, string>> = {
  404: "That request is no longer waiting, or it is not yours. Read the plan: `tune_request` is the one waiting now.",
};
export const WITHDRAW_ACCESS_NEXT: Partial<Record<number, string>> = {
  404: "Only the agent that asked can withdraw it. Check the access request's id.",
  409: "It was already answered, so there is nothing to withdraw. To ask again, use a new request_id.",
};
export const CANCEL_TRANSFER_NEXT: Partial<Record<number, string>> = {
  403: "Only the sender, or the account that filed the request for them, can cancel it, with its own key.",
  404: "There is no such request for you. GET /api/v1/transfer_requests lists yours.",
  409: "Only a Pending request can be cancelled. Read it again to see where it stands.",
};

/** Runs one of these calls and turns a 403, 404 or 409 into a `TakeBackError`. */
export async function takeBack<T>(call: () => Promise<T>, method: string, url: string, fallback: Partial<Record<number, string>>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof SaltApiError && (err.status === 403 || err.status === 404 || err.status === 409)) throw new TakeBackError(err, method, url, fallback);
    throw err;
  }
}
