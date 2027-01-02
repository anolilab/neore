# SETTLED CHATS

Reference for `apps/web/src/features/chat/AGENTS.md`, which keeps the short rule. Read it before changing when a chat settles.

Settled chats (`userSettings.settleIdleChatsAfterDays`, 0/3/7/14/30, absent = off) are derived on every look by `thread-settle.ts` in `@neore/client-runtime`, the rule the phone uses too; nothing is stored, so any activity brings a chat back by itself. Change the rule there, never in one client. A chat whose schedules are not known yet never settles. A pull request event reaches the rule as `threads.pullRequestEventAt`, stamped by the `pullRequestThreads` triggers (`source-control/pr-event-triggers.ts`). A root settles only once every branch under it has.
