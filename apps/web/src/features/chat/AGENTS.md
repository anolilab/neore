# CHAT FEATURES KNOWLEDGE BASE

## OVERVIEW

Core chat functionality with AI-powered conversations, thread management, and real-time messaging.

## STRUCTURE

```text
apps/web/src/features/chat/
├── core/               # Chat logic
│   ├── context/        # chat-context.tsx (chat React context)
│   ├── hooks/          # use-threads.ts, use-current-model.ts, ...
│   ├── utils/          # composer-submit, prompt-queue, mcp, readiness-gate, ...
│   ├── stores/         # chat-ui-store.ts (activeRightSidebarTab), thread-store.ts, ...
│   └── adapters/       # lunora-attachment-adapter.ts (upload + size limits)
├── thread/             # Composer and message UI (message-item.tsx; what a message's menu holds: message-more-menu.tsx)
├── thread-list/        # Sidebar thread list (hierarchical-thread-list.tsx, hooks/, stores/); the list never shows a search: `search/` does, over the chat or on a phone's own screen
├── sidebar/            # thread-sidebar.tsx: right panel tabs summary, prompts, variables, pins
├── pins/               # pins-sidebar-tab.tsx, pin-item.tsx
├── tags/               # Thread tagging system
├── collections/        # A person's named sets of their own chats: menus, dialogs, "Archive all" (backend: chat/collections)
├── header/             # chat-header.tsx and header actions
├── components/         # Shared chat components (cinema-studio, reference-picker, ...)
├── prompt-improvement/ # AI prompt enhancement
├── sharing/            # Public thread page, share button, use-thread-shard.ts
├── forward/            # Forward selected messages to another thread
├── group/              # Group chats (use-group-chat.ts)
└── link-preview/       # Link preview cards
```

## WHERE TO LOOK

| Task                    | Location                                | Notes                                                         |
| ----------------------- | --------------------------------------- | ------------------------------------------------------------- |
| Thread management       | core/hooks/use-threads.ts               | Thread CRUD operations                                        |
| AI model integration    | core/hooks/use-current-model.ts         | Model selection and configuration                             |
| Message handling        | lib/agent (`toUIMessages`, re-exported) | Message format conversion                                     |
| Prompt improvement      | prompt-improvement/                     | AI-powered prompt enhancement                                 |
| Thread tagging          | tags/                                   | Thread categorization                                         |
| Chat context            | core/context/chat-context.tsx           | React context for chat state                                  |
| Pinned goal             | goal/pinned-goal.tsx                    | Owner pin; `send-message.ts` applies it when no goal is armed |
| **Pin messages**        | **pins/**                               | **"Pin message" in message-more-menu.tsx**                    |
| **Right sidebar tabs**  | **core/stores/chat-ui-store.ts**        | **`activeRightSidebarTab` state + setter**                    |
| **Right sidebar panel** | **sidebar/thread-sidebar.tsx**          | **Tabs: summary, prompts, variables, pins**                   |

## CONVENTIONS

- **Component hierarchy**: Core logic in core/, UI in components/
- **Hook-driven**: Most functionality via React hooks
- **State management**: Stores for complex state, hooks for simple state
- **Type conversion**: UI message converters for format consistency

## RIGHT SIDEBAR TAB STATE

The `chat-ui-store.ts` manages which tab is active in the right sidebar:

Read it with `useChatUIStore(selectActiveRightSidebarTab)` (default `"summary"`), switch with `selectSetActiveRightSidebarTab` (e.g. to `"pins"` after a pin).

Tabs: `"summary"` | `"prompts"` | `"variables"` | `"pins"` | `"files"` (and any future tabs added to thread-sidebar.tsx).

**Files tab** (`files/`; a host thread, flag `host-files-viewer`, desktop app only): the tree, search and viewer read the person's
computer through `requestHostFiles` after a ticket from `acp.files.issueTicket`; the backend sees no path or byte except lines the person
quotes into a message ([rules](../../../../../docs/agents/files-viewer-quote.md)). Otherwise a path, name, search and a file's bytes live in
component state only: never a query or mutation, `history`, storage, a URL or analytics (`files-tab.render.test.tsx` checks it). The open
file is `PreviewFile` with a `rel`; its panel reads its own bytes, an image is a `blob:` URL revoked on cleanup. "Save a copy" (`file-save-button.tsx`) reads the whole file again (`op: "save"`) into one download. Both are `lazy()`: keep them out of the entry chunk.

**Text an agent wrote on an approval card** (a command, a tool's arguments, a plan, instructions) is drawn through `requests/unseen-text.tsx` with its `kind` (a command or path, a file, prose); a string in a sentence goes through `spelled`. Each hidden character is a mark of its own in place, one `UnseenWarning` is the Allow button's description, and such a card offers no "Always allow". A card that draws a field of the call without it fails `thread/tool-approval.fields.render.test.tsx`, which puts a character at the end of each string of a sample call: add a new tool's call there. **A box that scrolls on an approval card** is a `RequestBox`, or `RequestTextBox` for text as written (`requests/request-box.tsx`), inside the card's `CutBoxes`: it measures itself and says under the box when text is out of view, and the Allow button carries that line (`describedBy`). Never a bare `max-h-*` with `overflow-auto`. The desktop window's twin is `scrollBox` (`apps/desktop/src/device/window/scroll-box.ts`).

**Requests** (`requests/`): a card that waits for the person draws itself in `RequestCard`: in the tray above the message box while open, else in the
transcript. It remounts between the two, so keep its state above it. Its buttons are `RequestButton` / `RequestChoiceButton`, which carry the keys.
A coding agent's plan card (`host/`) keeps the "Ask for changes" words in `host/plan-changes.ts` (flow: `use-plan-changes.ts`). A `cancelled` end holds them like any queued message: an agent's own cancel after a declined plan and a Stop on the computer look the same to the web.

**Scrolling panes** (`split/scrolling-panes.tsx`, Labs, off by default): past three panes only the chats in view, the last few seen and those with queued messages are mounted (`use-live-panes.ts`): each holds live subscriptions. **Several agents** (`fan-out/`): the choice is state of the new chat's composer, in memory only; `handleSubmit` sends to them after every guard of a send, and what the line above the box says is where the message goes, so `pick` is undefined wherever that line is hidden. The ids of a try are kept until each agent has the message (`attemptFor`), so a second press starts nobody twice. A new way for a message to leave this composer goes where that line says or is not offered while agents are chosen, as hands-free mode; a text that sends itself (`cloudText`) hides the line and goes to the cloud. Show a chat in the split layout before the route names it (`open-side-by-side.ts`).

## ANTI-PATTERNS

- Don't bypass thread manager hooks
- Don't directly mutate UI state - use stores/hooks
- Don't mix message formats without converters
- Don't create chat components without proper TypeScript types
- A link to a chat spreads `useOpenChatLinkProps` (`split/use-open-chat-link-props.ts`); another click that opens one calls `useOpenChatClick` (`split/use-open-chat.ts`).
  Both honour the "where a sub-agent or side chat opens" setting (old stored key `subAgentOpenPlace`) and Ctrl, Cmd and middle-click. A plain `Link` skips both:
  only the chat list's own rows and the search's results (`search/`) are plain on purpose, as they always open in the main view or a browser tab.
- Don't import `@tiptap/extension-emoji` statically in the composer: its data is ~64 KB gzipped. Load it through `thread/composer-tiptap/emoji-shortcode/emoji-index.ts`, which the composer starts once the list can open.
- A composer text-input rule must be a plugin registered after `VimMode`, not an editor prop: editor props are asked
  before plugins, so a props handler runs ahead of vim's normal mode (`composer-tiptap/wrap-selection.ts`).
- A teammate's proposed message (`steer.teammate`) is withdrawn with `withdrawHeldSteer` and never sent by itself once vetoed; the owner's panel confirms it only while its whole text is on screen, so never clamp it.
- Never send a draft attachment that is not complete. A send pressed during an upload waits (`thread/upload-send-wait.ts`);
  a failed upload stops it, any edit (removing a file included) ends it with a notice, and a chat or account change, a
  manual Stop or a manual send that goes out ends it quietly. Keep the pending check in `handleSubmit` when changing it.
- **Voice notes** (`thread/voice-note/`, `core/utils/voice-note.ts`): the words travel on the attachment (`PendingAttachment.voiceNote`), so every path that copies or stores an attachment keeps them, and every send reads them with `voiceTranscriptOf`. Recorded as 16 kHz mono WAV only (the server refuses the rest). What the model gets is said before the send (`note-target-source.tsx`), and never more than is known. An unsent recording is played from its own peaks: the CSP lets media play from `blob:`, not a script fetch it. Text put back into an editor is `getTypedUserText`, never `message.text`, which holds the transcript.
- A collected chat renders once, inside its collection section (`use-thread-groups.ts` cuts it out before every other bucket), and the
  collection's status is read from its chats as their rows show it (`thread-list/lib/collection-state.ts`, the rank in
  `@neore/client-runtime`). A drop on a collection header or its chats files the dragged chat and changes nothing else; a member dropped
  anywhere else only leaves the collection (`apply-drag-end.ts`). While the list is the stored copy no status is shown: it holds no read
  state. "Archive all" always asks, is one call, and offers "Restore all" for ten seconds only for the batch it wrote. A waiting row (`thread-node.tsx`) reads `getWaitingDetails` (once for the list, only while a listed chat waits: `WaitingDetailsProvider`, a store, so a change re-renders its own row) for the question, the "+N" and `since`; it uses them only while the row still waits and the chat is not locked, an approval keeps the general sentence, and the question is drawn as plain text, never Markdown. The always-mounted `role="status"` keeps the general sentence; the question is the title link's description. An approval row alone offers "Review" (`thread-list/components/review-approval.tsx`): never approve what is not shown whole, never name the tool in the row, and send an answer only through `thread-list/lib/pending-answers.ts` (five seconds, Undo, dropped on sign-out, `isCurrent` asked right before sending). Why and how: `docs/agents/approve-from-row.md`. Settled chats (`userSettings.settleIdleChatsAfterDays`, 0/3/7/14/30, absent = off) are derived on every look by `thread-settle.ts` in `@neore/client-runtime`, the rule the phone uses too; nothing is stored, so any activity brings a chat back by itself. Change the rule there, never in one client. A chat whose schedules are not known yet never settles. A pull request event reaches the rule as `threads.pullRequestEventAt`, stamped by the `pullRequestThreads` triggers (`source-control/pr-event-triggers.ts`). A root settles only once every branch under it has.
- Restoring a coding thread's files (`checkpoints/`): shown only when the runner reports `checkpoints.fileRollback` AND the message's checkpoint is `ready` and `restorable`. The dry run's list is read by `getRestorePlan`, copied into state, then cleared with `acknowledgeRestorePlan` and removed from the query cache (the live read answers `cleared`); the choice goes back as row indexes, never paths. No copy may say the agent lost the later turns.
- Secret guard (flag `composer-secret-guard`, `thread/use-composer-secret-guard.ts`): `handleSubmit` and `handleSteer` hold a draft the shared detector flags once, then send the same draft on the next press; the check runs in the browser and the notice never prints the value. The main composer and the media dialog's "Run again"/"Edit and run" (same detector and flag, no second press: a flagged prompt is not sent and the dialog says so inline); the message editor and a queued chip's editor send unchecked. A new send path of the main composer calls `holdsSecretSend` first. Flag `composer-secret-attach` (`thread/use-composer-secret-review.ts`) keeps a PASTED secret out of the draft altogether: `handlePaste` runs every text through `holdPaste` before it is inserted or becomes a file, the value goes to `core/stores/held-secrets-store.ts` (this tab's memory only, cleared on an account change; never give it storage or devtools) and the draft gets a token (`[secret-k3f9]`, rules in `@neore/ai/utils` `held-secrets.ts`, shared with the phone), drawn as a chip (`composer-tiptap/extensions/secret-chip.ts`) from the token alone, so stored and parked drafts hold no value. A send of a draft with a token opens `review-secrets-dialog.tsx` (lazy), where each secret is saved, left out or put back as typed, and then goes on; "Save it" on the notice opens the same review for typed ones, and "Attach a secret" in the + menu is a typed value's own dialog (`attach-secret-dialog.tsx`). A value reaches the server only through `useSaveSecret` (`secret-destination.tsx`: `saveComposerSecret`, never `updateAIUserPreferences`, whose key is not sensitive; `gcTime: 0`). The editor does the same for every paste or drop it takes itself (`transformPasted` in `secret-chip.ts`), in the compact and signed-out composers too. A paste over `MAX_SECRET_SCAN_CHARS` is not read, and the person is told. Text that moves from the draft to a file leaves its chips behind (`secretChipsOf`), so a send still asks. The paste is read with the draft before it, since a label typed there makes the value a secret. The review stops at once when its chat, account or composer is gone (`isCurrent`): check it after every `await` there. What the person decided (`settle`) is not asked about again, and only that is approved: `handleSecretsDecided` opens the review again for anything else before the send goes on.
- The media gallery (`thread/media-gallery-view.tsx`) ticks write the composer's `attachedReferences`, the one list a send and the picker read, as `msg:<messageId>:<partIndex>` (index among the message's media parts = its `fileIds`): a generated image is a `chatFiles` row, so the server resolves that id itself (`backend/lunora/chat/reference-message.ts`) and never trusts the client URL. Ticks need the model's `maxReferenceImages > 0` and share its cap with the picker. The id is the one the server stamps on each part (`referenceId`, `getThreadUIMessages`), never counted in the web, and a tick is offered only where it is present. In a split view only the focused pane owns the composer (`composerActive`): an unfocused pane's gallery neither ticks, shows the strip, nor offers "Use in composer", since the stores hold the focused chat's references and settings. Its preview dialog keeps its edits in local state. "Use in composer" hands them to the composer; "Run again" and "Edit and run" send through `sendMessage` with `options.media` (`MediaRunOverrides`: image settings, video settings, references and the tile's own `model`, used INSTEAD of the stores; the composer's draft, settings and references stay untouched, and a failure is returned in the outcome, never handed back). They run the TILE as it was: its model, references (rebuilt from the ids the server recorded, `mediaRun` on the reply, `thread/media-tile-run.ts`) and settings; a tile with no record takes the chat's current model and the composer's ticked references. They share the composer's guards (`core/utils/send-guard.ts`: empty, too long, secret, busy, offline, streaming) and, while a reply or run streams (or an own run's placeholder is pending after a reload: `isMediaRunStoppable` holds the queue too), join the composer's queue (`QueuedPrompt.media`, mirrored with its overrides, put back at the head and paused when it fails to start, never steered). The run's `mode` travels with it (`MediaRunOverrides.mode`), never the composer's at drain time; `thread/use-tile-run.ts` builds the overrides in one place and remembers the last run so Retry sends it as it was; the record's values are only defaults ("Use in composer" writes what the person edited). They show only in the pane that owns the composer, with a line saying what they run with. A failed or refused run shows in the gallery as a status with Retry (`thread/run-failed-notice.tsx`) unless the chat's error banner already shows it. The Stop kept for a kick-off in flight is keyed by chat and prompt (`chat-context.tsx`, `hasStoppableRunForPrompt`). A media run has no stream: the composer's Stop follows `isMediaRunStoppable` (a pending stoppable placeholder of the person's own run), and the send's pending state follows the placeholder row until it settles (`mediaWait` in `chat-context.tsx`, bounded by `MEDIA_PLACEHOLDER_WAIT_MS`). The improve-prompt button shows in text and image mode (`prompt-improvement/lib/improver-mode.ts`); video and audio have no improver.
- MCP Apps (`mcp-app-frame/frame.ts`, view in `packages/chat-ui/src/chat/mcp-app-view.tsx`): an app runs in a frame page of our own, never in a third party's, and its bridge ends with the document its server sent. Keep `frame-src 'none'` there (it is what stops the app's frame from going elsewhere) and grant no `frameDomains`; a link opens only after the person saw its address.
- **The prompt queue is drained by one sender per chat** (`thread/composer-prompt-queue.tsx` while the chat's composer is mounted, `thread/offscreen-queue-sender.tsx` otherwise, mounted at the app root by `offscreen-queue-sender-host.tsx`). The tab-wide sender sends only messages the person queued in this visit (`core/stores/this-visit-queue.ts`: ids, memory only; marked by the main composer's `enqueue(..., { thisVisit: true })` through `queuedBehindTextReply`, never unless a text reply is streaming and no media run runs or waits ahead, and a media run that starts takes the marks back (`unmarkThisVisitIn` in the provider's `kickOffMedia`, which every media start passes through); a restore, a take-over, a held send, a media run and a coding agent's queue never mark), only for a chat not in `core/stores/queue-runner-registry.ts`, through the composer's own send (`runSendMessage` with `background: true`, under the queue id as `clientMessageId`). What only a composer sends correctly stays queued (`offscreen-queue.ts`: steers, media, references, unfinished files, custom endpoints, a chat or composer not in text mode, picks the chat no longer takes, host chats, an armed goal, unsent settings or a picked model the chat's row does not name, a row that names no model, `offscreen-queue-unsent.ts`) and an unreadable chat leaves the watch. Only in a chat the person owns (`not-owner` is a lasting hold): a failed reply pauses the queue, read from `lastRunFailedAt`, which only the owner's `getThread` carries (the status resets to `active` after a second). Lasting holds belong to the session (`draftGeneration`), and an empty read of a chat is asked again twice, with backoff, before it counts as gone. A regenerate is a starting send (`markSendStarting`), so the sender waits for it. A send answered 409 `CHAT_START_IN_PROGRESS` (`keepWhenInProgress`) goes back to the queue under its id, paused, never into a draft. It watches at most `MAX_WATCHED_THREADS` chats (one live subscription each: the 32 cap is shared with the open page). A new queued-message field or send path changes `isSendableOffscreen` and the background flavour of `send-message.ts` together; a failed or refused background send puts the message back at the head under its own id and pauses the queue.
