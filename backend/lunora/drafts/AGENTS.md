# UNSENT TEXT ON ALL DEVICES — AGENT NOTES

What a person typed in a message box and did not send, kept in `composerDrafts` so that their other devices show it. Off for everybody unless
`DRAFT_SYNC` is set, off for a person until they turn it on (`DRAFT_SYNC_DEFAULT` in `rules.ts` is the one value to change), and off where their
organization says so. The device's own copy is always the truth of that device.

## NOTHING TYPED IS LOST

- **A missing row never empties a box; only an `ended` one does.** Expiry, the limits and a removal by an organization DELETE rows. Only a send, an
  emptied box or a choice between two versions ENDS one, which leaves a row with no text for 90 days.
- **Every write names what it was typed on** (`rules.ts#isBaseOf`): the revision, or the id of its own last save without an answer. Anything else is a
  `conflict`, and both texts stay. Revisions, never clocks.
- **A send ends its draft in the transaction that saves the message** (`store.ts#endSentDraft`, from `createThreadWithInitialMessage` and
  `saveStartPrompt`), and only the version it was written from: what another device added since was not sent. A draft the server never saw is noted as
  ended too, since its first save can still be on the way. An ended row names the last revision that is over: a device with a later one keeps its copy.
- **A switch-off and a removal by an organization take the open rows only.** Without the ended ones, a save that comes late from a device that was away
  would bring back what was sent.
- A chat's box has one open draft. The box for a new chat has a few beside each other, and other devices are OFFERED them, never filled with them.

## WHO READS IT

- The person's own live sign-in on the web, in the desktop app or on the phone (`callerSignInStanding` is `own`), reads included. Not an admin acting as
  them, an API key or an extension.
- **No model, tool, search, memory, statistic or log.** `access.guard.test.ts` lists the files that may name the table or open its text.
- The text is encrypted (purpose `drafts`), a `v.sensitive` argument, and never in the answer of a mutation, which the runtime keeps for a day. We hold
  the key, so say "encrypted", never "we cannot read it".
- The argument is called `slot`, never `threadId`: a client routes a call that names a thread to the shard of the chat's owner.

## WHAT STAYS ON THE DEVICE

- A text that holds a secret, whole: the row is `held` and what was stored goes. The client also waits while the word at the caret may still become one
  (`mayBecomeSecret`); the server cannot know the caret and checks only what is complete.
- Every chat but the person's own cloud chats: locked, temporary, in the trash, on a computer, a worker's, shared with them. Locking a chat or making it
  temporary removes its rows in the same transaction (`deleteDraftsOfThread`); a new such state must too.
- Files, images and voice notes: `left` holds counts alone.

## AN ORGANIZATION CAN ONLY TAKE IT AWAY

- `unsentText: "off"` in the policy, not a managed setting: those can be locked ON, and nobody may turn this on for a person. A policy that cannot be read
  stops saves and reads, and deletes nothing.
- The space of the box for a new chat comes from `callerPlace`, never from `ctx.user.activeOrganization`: that one is empty for the desktop app and the
  phone. The box shows drafts of every space, so each row is judged by the organization it was typed in,
  and keeps it when it is typed on elsewhere (`begunIn`, which the device remembers too: the switch deletes the row that knew).
- **Open, before the first client ships:** `begunIn` names where a draft was begun, not every space it was typed in. Text typed on in an organization that
  has it off is refused there, and would still be saved from the next space. The device must remember each organization its text was typed in, a refused
  save included, and send them all; the server then judges each, and keeps a draft of two on the device.
- Saving such a policy removes what members have in its space (`policy.ts#fanOutDraftRemoval`; a refused save removes the rest), and each is told once
  (`userSettings.draftsRemovedByOrganizationAt`).

## COST

- A save writes the draft's row and every index of the table again, whether its columns changed or not: a shard's row is one JSON document and its
  indexes are expressions over it. An index here is one more billed row for each save, so add none for what is asked rarely.
- When to save is the client's (`packages/client-runtime/src/draft-sync.ts`), as is what to do with what arrives.
