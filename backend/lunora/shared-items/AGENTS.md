# SHARED ITEMS — AGENT NOTES

The rules for working in `backend/lunora/shared-items/` (`listSharedItems`, behind Settings, "Shared by you"). What a person shares NOW; what
they did is `sharing-history/`.

- **A new way to share an item adds its source** (`sources.ts`), its kind in the web's `shared-item.ts`, its case in `revoke-share.ts`, and a row in both tables of `functions.test.ts`. A share the list misses reads as "nothing is shared".
- **Read only.** A row is ended by the mutation its own dialog calls, which checks the caller again; never add a write here, and never one "revoke all" that skips those checks.
- **Keyed on the caller, always.** The `.global()` grants, invites and snapshot links are read through `systemDb` (their policies admit a row only once its chat or page was opened), so the caller's id in the `where` is the whole boundary. Read them on the primary: a replica could still show a share just ended.
- **Built field by field**: never a token, its hash or a document's content. A chat's title only where `cardMayShowTitle` says so. A person's address is shown to the owner alone, as in the chat's own dialog.
- **Only what still shares something**: not an expired, used or revoked invite, a tombstoned grant, or a chat being deleted for good. A TEMPORARY chat, and one in the trash until its job has run, keep their grants and invites, so those are listed (a temporary one's without a title); their links and organization share are over. An organization share is the thread's own field (`orgSharedWith`), never a `threadShares` row.
- A page can be short or empty with more behind it; only `continueCursor: null` ends the list. A source whose rows hold whole documents is `isHeavy`: one such page a call. One that reads chat rows weighs them (`ReadMeter`): a system prompt can fill a row.
- Left out on purpose: the projects and prompts of an organization's space (membership opens them, not a share), and a dev server on the owner's own devices.
