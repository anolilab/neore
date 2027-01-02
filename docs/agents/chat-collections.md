# COLLECTIONS IN THE THREAD LIST

Reference for `apps/web/src/features/chat/AGENTS.md`, which keeps the short rule. Read it before changing how a collected chat is drawn or dropped.

A collected chat renders once, inside its collection section (`use-thread-groups.ts` cuts it out before every other bucket), and the collection's status is read from its chats as their rows show it (`thread-list/lib/collection-state.ts`, the rank in `@neore/client-runtime`). A drop on a collection header or its chats files the dragged chat and changes nothing else; a member dropped anywhere else only leaves the collection (`apply-drag-end.ts`). While the list is the stored copy no status is shown: it holds no read state.
