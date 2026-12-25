# @neore/preview-wire

What the parties of a shared port preview agree on, in one place, with no dependency and no platform API beyond Web Crypto:

- `frames`: the frames on the one WebSocket between a computer and the relay (`services/preview-relay`), and the credit that keeps a slow
  reader from filling the other side's memory.
- `limits`: what one share may use. The relay and the computer both hold to them.
- `tickets`: the short, single-use tickets the backend signs and the relay redeems.

Used by the relay, the desktop shell and the backend. Reasoning: `docs/agents/desktop-preview.md`.
