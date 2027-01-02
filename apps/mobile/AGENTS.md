# MOBILE APP KNOWLEDGE BASE

## INVARIANTS

- **Mobile offline cache** (`src/offline/`; read [the reference](../../docs/agents/mobile.md#offline-cache) before a change) — a read-only copy, bound to one
  account and emptied at sign-out BEFORE the server is asked. No outbox: offline, `write-gate.ts` disables every write control, and the app never sends anything it saved by itself. Any Lunora `.mutation(` call
  must pass `onlineOnly: true` (`reconnect.test.ts` scans for it). Locked chats are never cached, and a chat the server refuses is forgotten. A row absent
  from a read proves no deletion, except in a COMPLETE first-page list read: after every list read, and when an open chat is no longer shown, the phone asks
  about what it has saved and was not listed (`chat/gone-chats.ts`, `getGoneChats`) and forgets what is deleted, locked or in the trash. A read stamps its rows with the moment it STARTED. `canWrite` stays false after
  a reconnect until a request has answered. The file lives in the cache directory, which no backup copies but the system may empty: what is a copy of nothing (drafts, unsent messages, recent searches) lives in
  the attached file `kept`, in `noBackupFolder()` (native, `modules/no-backup-folder`). One transaction never writes both, and nothing else may need `kept` to open (`kept-file.ts`). Bump `SCHEMA_VERSION` with any `SCHEMA` change; `KEPT_SCHEMA` (`kept-file.ts`) changes by a step that keeps the rows.
- **Return to the front** (`src/offline/return-signal.ts`, [reference](../../docs/agents/mobile.md)) — a return or a network change re-reads the screen on top once (`useResumeTick`), never a covered one. **Reading ahead** (`src/offline/read-ahead.ts`, [reference](../../docs/agents/mobile.md#reading-ahead)): after a list read, the newest page of up to 3 finished, unread chats is saved through the chat screen's own read, on Wi-Fi with the app in front, one at a time; it marks nothing read, gives way to a tap, and never repeats for the same content.
- **An agent's changes** (`src/chat/agent-changes/`, [reference](../../docs/agents/mobile.md#an-agents-changes)) — a patch lives in `agentPatches` alone, drafted comments in `diffComments`: never in the offline copy, a route or a log. A draft empties when the server has its message.
- **Collections** (`src/chat/collections/`, [reference](../../docs/agents/mobile.md#collections)) — a person's own chats filed under a name. A chat renders
  once, inside its section. The header's state shows only after a live read, never from the saved copy. Every collection write is one `onlineOnly: true` call;
  "Archive all" asks first. The members ride the FIRST read of the list only, and that read clears `collection_id` of every saved chat it does not list.
  The words are per-language tables (`text.ts`, `pickByLocale`); a count follows a colon, never a plural phrase.
- **Settled** (`src/chat/settled.ts`) — a read-only group at the end of the list, folded by default, by the web's own rule
  (`isSettledThread` in client-runtime). It needs the person's setting and `getResumableThreadIds`, read beside the first page; a
  failed or partial read settles nothing. A row carries what the rule reads in `settle`, set on live rows only and never saved, so
  the saved copy never settles a chat.
- **Chat search** (`src/chat/search/`, `app/search.tsx`) — titles, summaries and linked pull requests or issues through
  `searchThreads`, one read per typing pause, an answer shown only for the exact query on screen. Offline changes what is said, not
  whether it asks: a request that gets through is what ends the offline state. The last ten searches live beside the offline cache
  (`changeRecentSearches`, `kept_meta`), so they are the account's alone and go first on sign-out; the rules are shared with the
  web (`recent-searches.ts` in client-runtime). A search is kept when it is submitted, run again, or a chat is opened from it.
- **Sending a message** (`src/chat/start-send.ts`, `chat-api.ts`, `unsent-send.ts`; [reference](../../docs/agents/mobile.md#sending-a-message)):
    - One `clientMessageId` per composed message, sent on `/v1/chat` and reused on every retry: the server saves it once. A try with no answer is resent a bounded number of times under the same id; 409 `CHAT_START_IN_PROGRESS` and `session_starting` are waits, not failures; 422 `CLIENT_MESSAGE_ID_REUSED` is shown, never retried; a 200 with `duplicate: true` opens the first send's chat, and a start with `streaming: false` follows no stream (the saved reply is read).
    - A message has ONE record from before its first request until the server has it or its person drops it (`returned-prompts.ts`; only that store changes it). A send that fails leaves an item above the message box, never merged into the composer; Resend reuses the item's id and `model`. `unsent-keeper.ts` keeps the records on the phone for 30 days and never writes a secret; nothing saved is sent by the app on its own.
    - A chat the server refuses forgets its items. Sign-out stops every send still retrying (`sendSessions`), clears the returned prompts, and keeps sends closed until the next sign-in.
    - Match codes lower-cased: the gateway passes `/chat/start`'s SCREAMING_CASE, the public API uses snake_case.
- **Receiving a share** (`src/share-in/`, `app/+native-intent.ts`, [reference](../../docs/agents/mobile.md#receiving-a-share)) — a share opens a NEW chat with its
  text and files at the message box; nothing is sent. The native payload is taken once and waits in memory for its account; a sign-out drops it. The route
  names it by id, never by content, and the draft carries `draftFrom: "shellLink"` until it is sent or emptied. expo-sharing is patched and built from source
  on Android. Changes here need a native build; check them with `expo prebuild --no-install` in a copy outside the repo.
- **Files of a message** (`src/chat/attachments/`, [reference](../../docs/agents/mobile.md#files-of-a-message)) — from a share, or the "+" of a cloud chat (camera, photos, files); on the
  phone until Send, which uploads them one at a time and then starts the chat with their `fileIds`. One that fails sends nothing and stays. Types, sizes and the count come from the backend's own
  rules (`file-rules.ts`), and the share settings in `app.json` are tested against them. A file's copy is deleted once it is no longer needed.
- **Stop** (`src/chat/use-stop-reply.ts`) — shown while `getActiveStreamForThread` answers a stream; cloud: `stopRun`, computer turn (`hostState`): `cancelHostTurn`, both with the `streamId` on screen; a group chat (`stopRun` refuses it): `stopGroupTurn`. It is the "Replying" row on top of the message box's tray, at rest and open (Send shows beside dictate only while it can send typed text). The box is one line at rest and opens on focus, text, files, a secret or dictation; its field is the same mounted element in both (`chat-composer.tsx`). A stopped stream ends `done`. Media runs are no stream: not stopped here.
- **A coding agent's form questions** (`src/chat/host-questions/`, [reference](../../docs/agents/mobile.md#form-questions)) — followed only while the reply is a
  computer's turn. Drafts live in `useHostQuestions` at the screen, never in a card. The rules are the backend's (`@neore/backend/acp/question-draft`), shared
  with the web. A refused or failed answer keeps what was typed. A locked chat shows none (the phone has no unlock flow).
- **The suggested next prompt** (`src/chat/suggested-prompt/`) — the first of the suggestions the server wrote for the newest reply
  (`getCachedFollowupSuggestions`; nothing here calls a model), above the box while it has been empty since the suggestion came. A tap, or a space alone in the
  empty box, puts it in the draft with `draftFrom: "suggestion"` (`DraftStore.fill`), never sends it. Cloud chats only.
- **Jumps between the person's own messages** (`src/chat/own-messages/`, [reference](../../docs/agents/mobile.md#jumps-between-own-messages)) — whose a message is, and what stands for it, comes from `own-text.ts` alone and is saved with the row (`ownText`). `useMessageList` owns the list's scroll; the search for older messages is a fill (`requestFill`), never a loop of its own. The person's scroll ends a jump, its search and its hold; no total is claimed unless `olderCursor` is `null` and there is no hole (a saved copy has neither).
- **Files in a chat** (`src/chat/files/`) — a message's file parts are shown below its text: a picture is drawn only from our own storage's origin, any other
  file is a card (a person's own `audio/wav` is a voice note, played by the one `voice-player.ts`, its transcript apart), and one the server holds back (`nsfwStatus`) is neither drawn nor opened. All of it lies under `<cache>/chat-files` and goes at sign-out
  (`emptyDevice`): a picture is drawn from a file there (`pictures.ts`), never by its address, since the image loader's own cache cannot be emptied. They also go with a
  chat the server refuses: whatever forgets a chat's saved copy goes through `withChatFiles`. A press hands the file to the system's sheet, one at a time, and
  none after the chat was left. The signed address lives on the live row only: a saved row keeps the label `[Attachment]`. An agent chose the name: `safeFileName` it.
- **A chat that runs on a computer** (`src/chat/host-run/`) — `getHostSession` answers a session for it and `null` for a cloud chat; a send asks the server when
  that answer is not in yet, so a message never goes to the wrong runner. It is `postHostMessage` (client-runtime, shared with the web) with the
  `clientMessageId` as request id, in the same send path as a cloud start (retries, returned prompts, sign-out). No relay is followed: `HostTurnView` reads
  `getStreamBody` once a second while the turn is live, the same for a turn sent elsewhere or before the app was closed, and says "Working" only from
  `hostState: running`. The turn's end (`lastEndStreamId`) reads the saved reply. One message at a time; an ended session takes none unless `canReopen`, and one that moves (`move`) waits. A send says `typed` or `own` (Continue) only of text that names nothing of others': without either, Claude Code is started again and its background work ends ([which text](../../docs/agents/acp-key-chats.md)). **Words added to the turn that runs** (`host-run/add-to-turn.ts`; [reference](../../docs/agents/mobile.md#words-added-to-a-running-turn)): "Add to this turn" by `createSteerWords`' rules (the web's), after the same secrets review as Send. Words that may be in the turn go out again alone on either button; the words of an add that is out are never saved as the chat's draft; words the computer never took wait in the store and are put back by the person, never merged by themselves.
- **Commit and pull request from the phone** (`src/chat/host-commit/`, [reference](../../docs/agents/mobile.md#commit-and-pull-request-from-the-phone)) — a header action of a chat that runs on a computer, shown only while `getDirectCommitFlag` says the web's flag `direct-commit-pr` is on for the account (the phone's PostHog cannot read flags), to the chat's owner, never for a locked chat. The rules are the web's (`host-commit.ts` in client-runtime). The commit is one `onlineOnly: true` call; only the computer's answer says it was made or pushed, and an answer for an earlier commit is dropped. Message, title, description and file list live in the screen's state: never saved, never logged.
- **Starting an agent on a computer** (`src/computers/`) — only a pair of agent and folder approved on that computer (`acpOffers`), on an online one, and only in
  a project it is limited to (`startTargets` in client-runtime, shared with the web). The list is read every 15 s, since "online" is the age of a heartbeat.
  One start at a time, kept outside the screen (`agent-starts.ts`); one whose answer was lost is asked for again under the same `clientId`, which finds the
  first agent's chat, and keeps that id through a refusal of a later try.
- **Signing a coding agent in** (`src/computers/sign-in/`, [reference](../../docs/agents/mobile.md#signing-a-coding-agent-in)) — the web's rows, own desktops only, shown when the build says `EXPO_PUBLIC_AGENT_SIGN_IN_RELAY=true` OR the server says the flag `agent-sign-in-relay` is on for the account (`useSignInRelay` over `getRelayFlags`, the answer the web reads too; any failed read is off); the link and the agent's words are read, never saved, shown whole, opened in the system browser; writes are `onlineOnly: true`.
- **What slows a computer down** (`src/computers/diagnostics/`; [reference](../../docs/agents/desktop-usage.md#the-page-on-another-device)) — asked of the computer only while the screen is in the front; figures, rules and the asking are the web's (`@neore/client-runtime/device-usage`). Nothing of it is saved or logged, a locked chat has no title, and a Stop asks first and again before it forces.
- **A coding agent's permission requests** (`src/chat/host-permissions/`, [reference](../../docs/agents/mobile.md#a-coding-agents-permission-requests)) — followed (`getHostPendingPermissions`) only while the chat's live reply is a
  computer's turn (`useStopReply().isHost`). The card shows the request whole and offers Decline and Allow once ("Start" for a plan), never an "always", and Decline only when the request was cut, came after outside content, is of a session loaded from a saved one (`restored`; one Neore resumed itself, `resumed`, is allowed, with a note and `resumedShown`), is an `execute` call that names no command, or asks to leave plan mode with no plan; every text of the agent's is shown with its hidden characters written out (`UnseenText`), and a plan is shown whole
  (`planShown`, without which the server refuses the allow). One answer per request: the buttons stay off until the request leaves the list, or 75 s pass. A lost connection under an answer is told as unconfirmed, never as not sent. No `channel` is sent (that is the alert's), and typed text never answers a request.
- **Travel** (`src/time-zone/`) — the chat list offers to switch the account to the phone's time zone, by the rules shared
  with the web app (`travelAction` in client-runtime). It never switches unasked unless `userSettings.autoUpdateTimezone` is on
  and THIS phone moved. What was asked is kept in the secure store for one account and goes with a sign-out.
- **Voice input paths** (`src/voice/`, [reference](../../docs/agents/mobile.md#voice-input)) — the cloud by default, or the phone's own recognizer. There is NO
  fallback between them: a press that cannot be served shows a message and records nothing. The recognizer is one per app (`createRecognizerLock`). Hold, or
  tap for hands-free, up to `MAX_DICTATION_SECONDS`. A cloud recording that did not get through is KEPT (`failed`) until it is sent again or discarded.
  It goes on when the app is left (native build; `RECORDS_ON` in EVERY `setAudioModeAsync`), and no timer or send may be relied on out there.
- **Push registration** (`src/notifications/`; read [the reference](../../docs/agents/mobile.md) before a change) — the Expo push token is registered on
  sign-in, a CHANGED token and return to the front; the system prompt shows only after a sent message. The token is never logged; sign-out closes the
  gate, then releases the token before the grant is revoked. A push carries a generic alert and ids only. A host permission's Allow once reads the pending
  request when tapped, sends its allow-once option with `channel: "push-action"`, and never for a command (`HOST_COMMAND`); a failed answer is told once
  (`host-answer-failed.ts`: open the chat, whose card answers it), an unconfirmed one is never called not sent, and a tap is answered once per run.
- **Project writes after a reconnect** (`useProjectConfirm`, same reference) — a resumed subscription does not clear `canWrite`: a project screen reads its
  own project once per refresh tick and per minted token while it waits, with `primary: true`. Sub-agent questions in a chat and a project's "Servers and
  apps" screen: `docs/agents/mobile-sub-agent-questions-and-tools.md`.
- **Pull requests** (`src/pull-requests/`, `app/pull-requests/`, [reference](../../docs/agents/mobile.md#pull-requests)) — read from the Git host on opening, on
  Refresh and on a reconnect; never polled, never saved. A pull request and its checks are ONE read, so the checks are those of the commit on screen.
  A merge takes two presses, is bound to the snapshot it was opened over, is sent once, and never overrides a block. A stacked one is merged on the web only.
  A review draft is the server's row; writes run one at a time, a failed one keeps the typed text, and one with no answer is `unconfirmed`, never repeated.
- **Actions on one chat** (`src/chat/swipe/`, `src/chat/thread-menu/`, `thread-text.ts`) — a swipe of a list row runs what Settings names for that side
  (`swipe-setting.ts`, this phone only; default: left archives, right snoozes); the row's accessibility actions are the same choices, and a delete always
  asks. A chat's title opens Snooze or Wake and Archive or Restore for its owner, never for a locked chat (the server sends no title for one).
  Archiving is our "settle"; the list offers Undo for 10 s. An action elsewhere reaches the list through `threadChanges`. Neither a snooze nor
  a restore moves the chat's stamp, so what was done here is kept over a read that began before it (`list-changes.ts`) and saved, never re-read: a first page
  need not hold the chat. Actions run one after another (`inTurn`). Snoozed chats in no
  collection sit in one fold, closed at first. A snooze with no end, and one that waits for a pull request, hold a time that is never printed: `snoozeLineOf`.
- **Secrets in the message box** (`src/chat/secrets/`) — a secret that arrives by paste, share or dictation is taken out of the draft: its value stays in memory for
  that box alone (gone with the text, the chat or the account), a token stands in its place, and a send with one undecided opens the review first. Every send goes
  through `useComposerSecrets().send` (comments on an agent's diff: `comments-draft.tsx` checks what was typed); what arrives behind the review waits. A decision counts until the box is empty: dropped earlier, the review loops. Detector:
  `@neore/ai/utils`; places: `@neore/backend/secret-destination`, both the web's too. A value goes only to `saveComposerSecret`, never into a log or the offline copy.
- **App lock** (`src/app-lock/`, [reference](../../docs/agents/mobile.md#app-lock)) — optional, off by default, this phone only. `AppLockGate` builds nothing of the app before the first unlock of a
  launch, then covers it. An unreadable setting is a lock. Work that takes the person to another app and back (a picker, a permission prompt) goes through
  `appLock.handOff`; an answer from an alert's button waits for `appLock.untilOpen()`. A closed prompt never opens again by itself.
- **Hardware Enter** (`src/chat/hardware-enter.ts`, same reference) — a send needs the wrapper's submit AND the field's newline within `ENTER_PAIR_WINDOW_MS`; either alone sends nothing. The keyboard dependency is patched and needs a native build.
