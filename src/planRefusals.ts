// The two 409s of a plan with a waiting change request. `request()` throws them for every call that can meet them.
//
//   tune_request_pending  a direct change (`tunePlan`, `tuneStrategy`) to a field your waiting request names: nothing was applied.
//   plan_changed          the plan moved while you were asking (`requestStrategyTune`, `requestModeChange`), or a request being
//                         answered (`decideStrategyTune`) no longer fits: nothing was filed or applied.
import { SaltApiError } from "./apiError";

const nextStepOf = (body: unknown): string | undefined => {
  const next = (body as { next_step?: unknown } | undefined)?.next_step;
  return typeof next === "string" ? next : undefined;
};

/** 409 `tune_request_pending`. `fields` are the ones the waiting request holds. Wait for the answer, or take the request back with
 *  `client.withdrawStrategyTune(apiKey, mandateId, err.requestId)` and send the change again. */
export class TuneRequestPendingError extends SaltApiError {
  nextStep: string;
  fields: string[];
  requestId: string;

  constructor(method: string, url: string, status: number, body: unknown) {
    super(method, url, status, body);
    this.name = "TuneRequestPendingError";
    const b = (body ?? {}) as { fields?: unknown; request_id?: unknown };
    this.fields = Array.isArray(b.fields) ? b.fields.map(String) : [];
    this.requestId = String(b.request_id ?? "");
    this.nextStep = nextStepOf(body) ?? "Wait for the answer, or withdraw the request and send this again.";
    this.message = `${this.message} ${this.nextStep}`;
  }
}

/** 409 `plan_changed`: read the plan again (`client.mandates.get`) before asking or answering again. */
export class PlanChangedError extends SaltApiError {
  nextStep: string;

  constructor(method: string, url: string, status: number, body: unknown) {
    super(method, url, status, body);
    this.name = "PlanChangedError";
    this.nextStep = nextStepOf(body) ?? "Read the plan again, then ask again if the change still applies.";
    this.message = `${this.message} ${this.nextStep}`;
  }
}
