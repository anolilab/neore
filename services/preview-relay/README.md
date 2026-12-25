# Preview relay

Brings the owner's other signed-in devices to one dev server on their computer. The computer connects out to it (nothing listens on the
computer), and each share has a host name of its own on a domain that serves nothing else.

It is deployed only where a preview domain is set up. What to register and set: `docs/agents/desktop-preview.md`, "Setting it up". The rules for
changing it: `AGENTS.md`.

```bash
pnpm --filter preview-relay test    # in workerd, no account needed
```
