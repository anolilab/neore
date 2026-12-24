/** What a host says about a token a person pasted, before anything is stored. Each host's driver answers in this shape. */
import type { HostAddress } from "./host-address";
import type { BoundRequesterConfig } from "./origin-fetch";

export interface HostTokenCheckInput extends HostAddress {
    token: string;
    via?: BoundRequesterConfig["via"];
}

export type HostTokenCheck =
    | { expiresAt: number | null; login: string; status: "ok" }
    | { missingScopes: string[]; status: "missing_scope" }
    | {
          status:
              /** The token is good, the server refuses this caller (a blocked account, an address list). */
              "forbidden" | "host_error" | "not_this_host" | "rate_limited" | "token_expired" | "token_refused" | "unreachable";
      };
