# A WAITING ROW OF THE THREAD LIST

Reference for `apps/web/src/features/chat/AGENTS.md`, which keeps the short rule. Read it before changing what a waiting row says.

A waiting row (`thread-node.tsx`) reads `getWaitingDetails` (once for the list, only while a listed chat waits: `WaitingDetailsProvider`, a store, so a change re-renders its own row) for the question, the "+N" and `since`; it uses them only while the row still waits and the chat is not locked, an approval keeps the general sentence, and the question is drawn as plain text, never Markdown. The always-mounted `role="status"` keeps the general sentence; the question is the title link's description.
