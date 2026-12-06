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
- **Inbound mail** (`gmail-feed.ts`): the one read tool a watcher may call is the constant `GMAIL_INBOX_TOOL` (unverified against a
  live authenticated server; its response schema is strict, so a drift fails the check instead of reading as empty). The client
  is asked for that tool alone. `event-key.ts` is the `provider:account:object:id:event` key. See `docs/agents/triggers-connector-events.md`.
