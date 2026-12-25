# Approve or deny from the sidebar row

Rules in short: `apps/web/src/features/chat/AGENTS.md` (web) and `backend/lunora/chat/AGENTS.md`, "Open requests of one chat" (server).

## Which rows offer it

Only a row that waits for an approval shows "Review". A question, a locked chat, and an admin acting as the owner have none. Neither has a
chat that is not the person's own: `awaitingInput` is sent to the owner only. The row keeps its general sentence and never names the tool.

## What the popover shows

- It is a popover, or a sheet on a phone, and asks `getOpenApprovals` only when it opens.
- Each answerable request is the chat's own card (`ToolApprovalView`) with its arguments open. Approve and Deny are for that one call and
  stay disabled until it is shown. "Always allow" and the timed allows stay in the chat.
- What the server says is not answerable here points to the chat.
- An answer resumes the run at once, and `claimToolApproval` takes answers for the latest turn only. A second request of the same pause goes
  stale when the run moves on, so with more than one open the popover says so. The cards in the chat behave the same way.

## How an answer is sent

- It waits `ANSWER_UNDO_MS` in `thread-list/lib/pending-answers.ts`, in the tab's memory, one per request. The row says "Approving…" or
  "Denying…" with an Undo. A closed or reloaded tab sends nothing. A sign-out or an account switch drops it.
- `PendingAnswerSenderHost` is mounted in `__root`, so a page change does not drop the answer.
- The sender first reads the open requests again. One answered elsewhere is dropped without an error. It then asks `isCurrent()`: an answer
  dropped during that read is not sent. Keep that check right before the mutation.
- When the wait ends while Undo holds the focus, the sidebar takes it. On the page itself, an Enter meant for Undo would answer the open
  chat's request: the tray (`features/chat/requests/`) listens while nothing holds the keyboard.
- The card inside the chat, also in the tray above the message box, sends at once, with no wait.
