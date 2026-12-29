# Status check

Asks each minute whether Neore works and answers `GET /status.json`, which the public status page reads. The rules for changing it: `AGENTS.md`.

```bash
pnpm --filter status-check test    # no account needed
```
