# CONNECTORS — AGENT NOTES

## INVARIANTS

- **Connectors** (`backend/lunora/connectors/`) — each is a row pointing at the
  provider's OWN hosted MCP server; OAuth is discovered from that server
  (`lib/mcp-oauth.ts`, generic MCP-spec client: PRM → AS metadata → DCR or an
  env client → PKCE). The provider redirects to the APP route
  `/dashboard/settings/connectors/callback`, not the backend, because
  completion must run as the signed-in user to check the `state` owner — a
  top-level redirect carries no bearer JWT. Connected grants join chat as MCP
  servers keyed `connector:<slug>:<tool>`. GitHub Actions reserves secret names
  starting `GITHUB_`, so `GITHUB_CONNECTOR_*` is fed from `CONNECTOR_GITHUB_*`.
- **Inbound mail** (`gmail-feed.ts`): the two read tools a watcher may call (`search_threads`, `get_thread`) are in the constant `GMAIL_INBOX_TOOL` (unverified against a
  live authenticated server; its response schema is strict, so a drift fails the check instead of reading as empty). Each message must be in the
  inbox and match the owner's `from:`/`subject:` terms (`gmail-query.ts`: Gmail's precedence, saved with every group explicit) and have a usable time. The client
  is asked for those two alone. `event-key.ts` is the `provider:account:object:id:event` key. See `docs/agents/triggers-connector-events.md`.
- **Background refresh** (`refresh-sweep.ts`, timing in `lib/refresh-timing.ts`): a housekeeping sweep stamps `refreshAttemptedAt` on the grants due (connected or in `error`, refresh token, expiring within 30 minutes, used or connected in the last 14 days, not tried in 15 minutes; at most 50) and queues one job, which calls the SAME `obtainAccessToken` a run calls, and whoever sends a grant's refresh token first holds its lease (`claimRefreshLease`, 30 seconds; a claim that cannot be made is transient and never lets the refresh token go out; only the claimer's own lease is released, matched by its end time and the pair it was claimed for), so a run and the sweep never both spend one rotating refresh token; the other takes the stored pair, or uses its own token while that lives. Run paths pass `touch: true` (`lastUsedAt`, at most hourly); the sweep never does. A refusal marks the grant only while the row still holds the ciphertext that failed (`markGrantSignedOut`, which also writes the one `connector_sign_in` notice, deduped per connection; run paths' `markConnectorStatus` takes the same guard). A provider's refusal learned on a run path goes through the same sign-out that tells the person (`markGrantSignedOut`). **Invariant: a status write applies only to the exact pair that was used.** Every token comes with the ciphertext that produced it (`RefreshOutcome.encryptedTokens`), the 401 hook remembers it (`oauthHooksFor`, `pairUsed`), and the write is conditional on it; never read the row again after getting a token to learn which pair it was. A new sign-in clears `refreshAttemptedAt` and the lease. Off unless the PostHog flag `connector-refresh-sweep` is on (`lib/feature-flag.ts`, fails closed); the job reads the flag, and with it off defers its grants six hours (`deferGrants`). Never log or store a provider's error text.
