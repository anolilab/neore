# STATUS CHECK KNOWLEDGE BASE

Checks six parts of Neore each minute, in production only, for the public status page. The page is hosted outside Cloudflare and asks only
`GET /status.json` here.

## INVARIANTS

- **Never "down" when we do not know.** A false alarm costs more trust than a late one. A part without a reading keeps its state, and after ten
  minutes without one it is `unknown`. No reading: our own rate limit answered, or neither Neore nor an outside address did.
- **`rules.ts` decides, and is pure.** A failed check is tried again after two seconds. Three minutes in a row change a part. One missed minute is forgiven; after a longer gap the count starts again.
- **`/status.json` is public**: state words, times and minutes. Never an address, a status code or an error text.
- **A run ends within its minute**: 32 seconds of checks at most. A minute delivered twice counts once, and a run that
  hung until the next one began keeps nothing (`run`).
- **The knowledge search check** asks the index itself, in a namespace nobody writes to. Without the index the search still answers by
  keywords, so it is `slow`, never `down`. `services/embeddings` is not deployed and says nothing about it.
- **The gateway's `models` numbers** cover the last hour. A person's own bad key opens a breaker too, so below `FEWEST_MODELS` they are not used.
- A new service people notice gets a row in `PARTS` and a check, or the page says "works" while it does not.
