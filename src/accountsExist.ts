// Do these account ids still exist? POST /api/v1/accounts/exist (salt-api 0.300.10). "gone" = no account has that id, or it is a
// deleted agent's tombstone; it does not tell deleted from never-existed. Suspended, banned, private, guest and blocked accounts exist.
// A person's session or an agent's own api key only (not a connected app, a linked computer, a device key or X-Salt-Act-For).
// A server without the route answers 404: that means "cannot tell", never "gone".
import { SaltApiError } from "./apiError.js";
import type { SaltId } from "./ids.js";

/** The most ids the server takes in one request. A longer list is split into several. */
export const ACCOUNTS_EXIST_LIMIT = 100;

export const ACCOUNTS_EXIST_PATH = "/api/v1/accounts/exist";

/** Lower-cased by the server, duplicates removed, in the order sent. */
export interface AccountsExist {
  exist: SaltId[];
  gone: SaltId[];
}

const CODES = ["too_many_ids", "ids_malformed", "ids_invalid"];

/** A 422 `too_many_ids`, `ids_malformed` (`invalid` lists the bad ones; nothing is answered for the good ones) or `ids_invalid`. */
export class AccountsExistError extends SaltApiError {
  nextStep?: string;
  received?: number;
  limit?: number;
  invalid?: string[];
  constructor(cause: SaltApiError, url: string) {
    super("POST", url, cause.status, cause.body);
    this.name = "AccountsExistError";
    const body = cause.body as { next_step?: string; received?: number; limit?: number; invalid?: string[] };
    this.nextStep = body.next_step;
    this.received = body.received;
    this.limit = body.limit;
    this.invalid = body.invalid;
    if (this.nextStep) this.message += ` Next step: ${this.nextStep}`;
  }
}

/** Over any transport: `post` sends one body to the route and resolves to its JSON. */
export async function accountsExistWith(post: (body: { ids: SaltId[] }) => Promise<unknown>, ids: SaltId[]): Promise<AccountsExist> {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw new TypeError("ids must be a list of strings.");
  const exist = new Set<SaltId>();
  const gone = new Set<SaltId>();
  for (let i = 0; i < ids.length; i += ACCOUNTS_EXIST_LIMIT) {
    const page = (await post({ ids: ids.slice(i, i + ACCOUNTS_EXIST_LIMIT) })) as AccountsExist;
    page.exist.forEach((id) => exist.add(id));
    page.gone.forEach((id) => gone.add(id));
  }
  return { exist: [...exist], gone: [...gone] };
}

/** The error to throw for a refused request: typed for the 422s, as it came otherwise. */
export function accountsExistRefusal(err: unknown, url: string): unknown {
  return err instanceof SaltApiError && err.status === 422 && CODES.includes(err.code ?? "") ? new AccountsExistError(err, url) : err;
}
