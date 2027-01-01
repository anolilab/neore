# CODING AGENTS — REFERENCE

Reasons, history and detail of the rules in the `AGENTS.md` of the folder, moved out of it word for word. The rules stay in that file.
## Coding agents

From `backend/lunora/coding-agents/AGENTS.md`, word for word (the sentences that lost a part or all of themselves there):

- **Provider terms**: a run uses the person's own API key only, never a subscription token (Anthropic bars routing requests through plan credentials; Google bars pooling).

- Hosting Claude Code needs Anthropic's Commercial Terms accepted by the operator.

- E2B itself is unit-tested against a fake only.
