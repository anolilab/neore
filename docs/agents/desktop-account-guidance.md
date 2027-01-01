# Account guidance on the desktop

The reasoning behind the rules in `apps/desktop/AGENTS.md` ("Account guidance beside a send"). The backend composes the text
(`docs/agents/acp-context.md`), the core validates it (`packages/device-core/AGENTS.md`), and the desktop frames it, delivers it,
holds the switch and keeps it out of everything that is saved.

## Framing

The guidance goes to the agent as a block of its own in front of the person's text, so it is never part of what the person typed:
the turn the window shows, the observer, the posted `turn_start` and the saved message hold the typed text alone. The fence token is
24 lowercase hex digits drawn fresh for each frame and absent from the text (drawn again until it is), so nothing inside the guidance
can close the frame. The same shape is what an import accepts.

## Receipts, pairing and the epochs

- The only copy on disk is the held send's signed envelope, gone once the command is acted on. A call whose first outcome is known is
  answered from its receipt before the core's fresh refusal: the switch judges new work only.
- Two counters in the core: `pairingEpoch` (moves with every pairing, a re-pair of the same device included, and every unpair) is what a
  confirmation in the window is given under, so it is never applied under another pairing; `guidanceEpoch` (the pairing's, plus a count of
  the call's own target: this computer or that server) is what a prepared call carries, so a call whose receipt write stalled across an off and on again, a pairing or an
  unpair is dropped at dispatch with `context_off`. A server's own counter also moves when the server is paired again, and the window
  sends the epoch it read (`expectEpoch`) with the switch: a server that replaced the one the person confirmed is not given its consent.
- Pairing and unpair go through one chain (`exclusive` in `device/index.ts`): an unpair that started draining cannot clear the pairing
  that lands meanwhile, and a switch that is being turned on waits for both. While an unpair runs, `contextAllowed` refuses every guided
  dispatch and release (`unpairing`), so nothing new can be held that could not be failed once the credentials are gone.

## Opt-out

Turning the switch off, an unpair and a pairing remove the held sends that carry guidance and fail their turns, from the settings the core
answers with. A revocation is pending from before its write to the command log starts until it is written: a failed write is thrown, kept
and written again by the next settings update, guidance is not switched on while one is pending, and an unpair does not clear the pairing
until it is. The settings are saved either way, so the servers' approvals are reviewed whether or not the log could be written. What was
already handed to a session, or is queued behind a running turn, keeps the guidance it was accepted with (the first outcome stands).
Removing a server does the same for its held sends (`ServerAgents.drop`): they are withdrawn and the log settled before the runtime is
discarded, and a log that cannot be written keeps the server. A restart's refusal of a held send is pending the same way. The settings
update answers with the settings read after this cleanup, so a switch the cleanup reset is not drawn as on.

## Diagnostics

An agent may quote what it holds. A session that was sent guidance, or that loads or forks history while the switch is on
(`guidanceMayBeHeld`), reports a failed prompt, a failed start and an exit in the app's words, not the agent's text or its stderr.
Other sessions keep the agent's own text. The desktop does not own the agent's saved history, so it cannot tell which histories hold
guidance once the switch has been turned off; a per-session record belongs with the backend's delivery record (slice 5). Nothing
promises the agent does not quote guidance in a reply the app saves, and the confirmation says so.

## Imports

A replayed history may hold the frame as a user message, whole or cut at any point, once or several times in a turn. `FrameFilter`
(streaming, work bounded by the header, the unsearched text and the frame size) takes a frame out only when its header is exactly what
`frameContext` writes for a token of the right shape, its guidance does not hold that token and is at most 129 KiB in UTF-8 bytes (what a send carries, 64 KiB, once names are rewritten for Codex; the
sender's unit), and its closing line follows; otherwise the text stays, and later frames are still looked for. A turn that is only a
frame gives its slot back and is not counted as dropped.
