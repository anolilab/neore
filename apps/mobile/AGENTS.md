# MOBILE APP KNOWLEDGE BASE

## INVARIANTS

- **Mobile offline cache** (`apps/mobile/src/offline/`, mobile-acp-and-remote-control.md §3.5) — read-only
  `expo-sqlite` copy of the thread list, the last 50 messages of the 20 newest threads, and host/worker status. Every
  row has `syncedAt`; every upsert is guarded in SQL (`updated_at`, then `synced_at`) and `mergeRows` keeps the newer
  copy and drops nothing, because a row absent from either side proves no deletion (eviction by the caps is not a
  delete either). There is deliberately no outbox table: offline, `write-gate.ts` disables the composer, send,
  approve, cancel and start controls, and `reconnect.ts` only re-runs reads. Any Lunora `.mutation(` call in the app
  must pass `onlineOnly: true` (actions are never queued and take no such option), or the client queues it and replays it on reconnect (`reconnect.test.ts`
  scans for it). The cache is bound to one account (`bindOwner`; a different id empties it) and `clear()` runs on
  sign-out; a save from a screen of a signed-out account is refused. Sign-out empties the cache BEFORE it asks the
  server (`auth/sign-out.ts`), so a failing or hanging request leaves nothing behind. Locked threads are never cached,
  and a chat the server refuses (`FORBIDDEN`/`NOT_FOUND`/`THREAD_LOCKED`, not a lapsed sign-in) is forgotten with its
  statuses and cleared from the screen (`message-read.ts`). Every start signs the stored user in before the first
  token mint answers (`session-state.ts`, `isConfirming`: not offline yet, but every write control waits for the token like a
  connection being checked; the splash holds until the chat list has read its saved rows, at most 2 s,
  `splash-gate.ts`). A mint still out when a sign-in or sign-out starts applies nothing (`createAuthEpoch`); a sign-out closes the epoch until the next sign-in, so a mint begun during its teardown applies nothing either. A mint with no answer keeps them signed in without a JWT, which counts as offline; an answered "no session"
  signs out and empties the cache. Live queries wait for a JWT. A 401/403 mint clears the stored
  grant only while it still holds the grant that mint sent (a new sign-in's grant survives an old mint's refusal); every
  grant read, write and clear goes through one queue (`serializeGrantStore`), so that check-and-clear is atomic.
  **Stamps and races:** a read stamps its rows with the moment it STARTED (`syncedAt`), and only the newest read of a
  screen may paint or save (`createMessageReadGate`), because messages carry no server version. A thread missing from
  a COMPLETE first-page list read is pruned (`pruneThreads`, rows synced by a later read stay); a partial page never
  prunes. **Writes:** `canWrite` stays false after the network reports back until a request has answered, so the
  controls are off during the transition. Reachability is `isConnected` only (Android's `isInternetReachable` reads
  false until its probe ends) and a successful request overrides a no-network hint. Only fetch's own errors and the
  client's transport errors/timeouts are network failures (`isNetworkFailure`); other `TypeError`s are bugs. **The file
  lives in the cache directory** (`database-path.ts`), not expo-sqlite's default folder, which iOS backs up to iCloud;
  Android Auto Backup never copies the cache directory, so no backup rule is needed (the secure-store plugin owns the
  app's backup rules). `PRAGMA user_version` (`SCHEMA_VERSION` in `cache.ts`) drops and recreates the tables on a
  mismatch: bump it with any `SCHEMA` change. The screens are keyed by the signed-in account.
- **Collections** (`src/chat/collections/`) — a person's own chats filed under a name, from `getThreadListData`'s `threadCollections`
  and `collectedThreads` (a member can sit past the page). The saved copy holds each chat's `collectionId`, `awaitingInput`,
  `lastReplyAt`, `lastViewedAt`, `snoozedUntil` and the collection list (`cached_collections`, replaced whole by each live answer,
  an older read refused by its stamp); schema 3 adds the columns to a saved file and keeps its chats. A chat renders once, inside
  its section; one whose collection is unknown renders plain. The header's state (`collectionStatusOf` from client-runtime over
  `memberStateOf`) is shown only after a live read, never from the saved copy, and reads each root alone (no descendants are
  loaded). Every collection write is one `onlineOnly: true` call (charged once), offered only while `canWrite`; "Archive all"
  always asks first and changes nothing before the answer, "Restore all" is offered for 10 s and only when it archived a chat.
  The collection's members ride the FIRST read of the list only (a later page that carried them would end the read-through of
  archived pages early), and that read clears `collection_id` of every saved chat it does not list (`unfileThreads`): taking a chat
  out moves no stamp, so a plain save could not. Only the chats on screen can be picked (a folded collection's are not).
  The words are per-language tables (`text.ts`, `pickByLocale`); a count follows a colon, never a plural phrase.
- **Chat search** (`src/chat/search/`, `app/search.tsx`) — titles, summaries and linked pull requests or issues through
  `searchThreads`, one read per typing pause, an answer shown only for the exact query on screen. Offline changes what is said, not
  whether it asks: a request that gets through is what ends the offline state. The last ten searches live in the offline cache
  (`changeRecentSearches`, `cache_meta`), so they are the account's alone and go first on sign-out; the rules are shared with the
  web (`recent-searches.ts` in client-runtime). A search is kept when it is submitted, run again, or a chat is opened from it.
- **Sending a message** (`src/chat/start-send.ts`, `chat-api.ts`, `unsent-send.ts`):
    - One `clientMessageId` per composed message, sent on `/v1/chat` and reused on every retry: the server saves it once.
    - 409 `CHAT_START_IN_PROGRESS`: the first try is still saving. Wait and resend (past the server's 2-minute lease); not a failure.
    - A try with no answer (timeout, dropped connection, 5xx) is resent a bounded number of times under the same id.
    - 200 with `duplicate: true`: the first send's ids. Open that chat like any start.
    - 422 `CLIENT_MESSAGE_ID_REUSED`: show it, never retry, drop the id.
    - A send that still fails keeps its prompt as a returned prompt (`returned-prompts.ts`): an item above the message box,
      per chat, never merged into the composer. Resend reuses the item's id (`clientMessageIdFor`), and sending its exact
      text from the box is a resend too, but only when exactly one item holds that text (with two, each item's own Resend
      says which). An item leaves only when the start answers or the person discards it; it outlives the screen (in memory:
      a relaunch clears it). The reason is on the item only, not repeated in the red notice. The list is height-bounded and
      scrolls, so the message box stays in view. An item being resent is marked in the shared store (`setResending`), so its
      Discard and Resend are off in every screen until it settles. An unsaved chat has its own key until the server gives it a thread id (two new chats never share items); its items then follow it there (`move`).
      A send stopped before any try went out says so, not "may have been sent". A chat the server refuses forgets its
      items (`forget`), and a send settling after the refusal gives none back. An item shows three lines of its text and opens all of it in a read-only, scrolling view (`View full message`).
    - A send stopped before its first try sends nothing; sign-out ends the mint epoch before its first await (`runSignOut`).
    - Sign-out stops every send still retrying (`sendSessions`), clears the returned prompts, and sends stay closed until
      the next sign-in (a send begun mid-teardown is stopped at once). A stopped send moves no route, leaves its retry
      delay at once (`abortableSleep`), and changes nothing on the screen if its start answers anyway (`afterStart`).
    - A start with `streaming: false` (no `streamToken`) follows no stream: the chat's saved reply is read instead.
    - Match codes lower-cased: the gateway passes `/chat/start`'s SCREAMING_CASE, the public API uses snake_case. Nothing is polled for or resent by the app on its own: a returned prompt waits for its person, and its resend is idempotent.
- **Receiving a share** (`src/share-in/`, `app/+native-intent.ts`) — expo-sharing's config plugin adds the iOS share extension and the
  Android intent filters; a share opens a NEW chat with its text and files at the message box, never an existing chat's, and nothing is sent.
  `useShareIn` reads the native payload and clears it at once, so it is taken once (iOS keeps it across launches until cleared). It waits in
  memory (`incoming-shares.ts`) for the account that was signed in, or for the next one to sign in if nobody was; a sign-out drops what an
  account took, and a share is left with the system while the session is still `loading`. The route names the share by id (`/chat/new?share=`), never by content. The draft carries `draftFrom: "shellLink"`
  (`draft-store.ts`) until it is sent or emptied, and a returned prompt keeps it: the server binds the `clientMessageId` to it.
  expo-sharing is patched on Android (`patches/expo-sharing@58.0.25.patch`: the text beside several files, an address that cannot be read),
  so `package.json` has Android build it from source: without that the patch does nothing.
  `plugins/with-share-in.ts` names the extension after the app and stops Android from handing a taken share over again (a restored
  activity, Recents). Changes here need a native build; check them with `expo prebuild --no-install` in a copy outside the repo.
- **Files of a message** (`src/chat/attachments/`) — they stay on the phone until Send, which uploads them one at a time through the backend's
  upload route with the phone's own bearer (`upload-file.ts`; the bytes go from disk through the native uploader) and then starts the chat
  with their `fileIds`. What goes out is the text as it stood at the press; words dictated meanwhile stay in the box. Cancel, and taking a
  file out, stop the upload at once and send nothing. One that fails sends nothing and stays to try again; a returned prompt keeps its `files`, and its resend names the
  same ones. The type rule is the web's (`attachmentContentType` in client-runtime). Types, sizes and the count come from `@neore/backend/upload-file-types` and `document-limits` (`file-rules.ts`), and the share
  settings in `app.json` are tested against them. A shared file is moved to the app's cache (`share-in/kept-files.ts`) and deleted once it
  uploaded, was removed, its chat was left or its account signed out; a launch deletes what an earlier run left. A shared photo is made
  ready first (`photo-plan.ts`, `prepare-photo.ts`): the server takes no HEIC, so one becomes a JPEG, and a heavy JPEG or PNG is made smaller.
- **Stop** (`src/chat/use-stop-reply.ts`) — shown while `getActiveStreamForThread` answers a stream; cloud: `stopRun`, computer turn (`hostState`): `cancelHostTurn`, both with the `streamId` on screen; a group chat (`stopRun` refuses it): `stopGroupTurn`. It takes Send's place (Send stays only while it can send typed text). A stopped stream ends `done`. Media runs are no stream: not stopped here.
- **A coding agent's form questions** (`src/chat/host-questions/`) — while the chat's reply is a computer's turn (`useStopReply().isHost`), `getHostQuestions` is followed and each waiting question is a card above the message box. Drafts, errors and send marks live in `useHostQuestions` at the screen, keyed by request id (never in a card), so they outlive the live query and the app going to the background; a card's state goes when its question leaves the list. The rules are the backend's (`@neore/backend/acp/question-draft` over `question-answers`, shared with the web card). The one call is `answerHostQuestion` with `onlineOnly: true`, behind the `approve` write control; a refusal (`secret`, `too_long`, `not_waiting`, `offline`, `outdated`, `busy`) or a thrown error is words under the form and keeps what was typed; a taken answer whose question still waits after 75 s opens again. The phone passes no unlock proof (it has no unlock flow), so a locked chat shows none, and a refusal of the chat clears the cards. The alert for a question is an `ask_user` push: it opens the chat and has no Approve or Deny (it carries no approval or host request id). The saved reply's `hostQuestions` ride on the screen's rows (`toRow`) and are shown read-only; the offline copy does not hold them. No date picker is installed, so a date or date and time is a typed field that says its form (`YYYY-MM-DD`, `YYYY-MM-DD HH:mm`). Words: `host-questions/text.ts`.
- **The suggested next prompt** (`src/chat/suggested-prompt/`) — the first of the suggestions the server wrote for the newest reply
  (`getCachedFollowupSuggestions`; nothing here calls a model), above the box while it has been empty since the suggestion came. A tap, or a space alone in the
  empty box, puts it in the draft with `draftFrom: "suggestion"` (`DraftStore.fill`), never sends it. Cloud chats only.
- **Files in a chat** (`src/chat/files/`) — a message's file parts are shown below its text: a picture is drawn only from our own storage's origin, any other
  file is a card, and one the server holds back (`nsfwStatus`) is neither drawn nor opened. All of it lies under `<cache>/chat-files` and goes at sign-out
  (`emptyDevice`): a picture is drawn from a file there (`pictures.ts`), never by its address, since the image loader's own cache cannot be emptied. They also go with a
  chat the server refuses: whatever forgets a chat's saved copy goes through `withChatFiles`. A press hands the file to the system's sheet, one at a time, and
  none after the chat was left. The signed address lives on the live row only: a saved row keeps the label `[Attachment]`. An agent chose the name: `safeFileName` it.
- **A chat that runs on a computer** (`src/chat/host-run/`) — `getHostSession` answers a session for it and `null` for a cloud chat; a send asks the server when
  that answer is not in yet, so a message never goes to the wrong runner. It is `postHostMessage` (client-runtime, shared with the web) with the
  `clientMessageId` as request id, in the same send path as a cloud start (retries, returned prompts, sign-out). No relay is followed: `HostTurnView` reads
  `getStreamBody` once a second while the turn is live, the same for a turn sent elsewhere or before the app was closed, and says "Working" only from
  `hostState: running`. The turn's end (`lastEndStreamId`) reads the saved reply. One message at a time; an ended session takes none unless `canReopen`, and one that moves (`move`) waits.
- **A coding agent's permission requests** (`src/chat/host-permissions/`) — followed (`getHostPendingPermissions`) only while the chat's live reply is a
  computer's turn (`useStopReply().isHost`, which the server never reports for a locked chat). The card shows the request whole and offers Allow once
  and Decline, never an "always"; decline only when it was cut, came after outside content, is of a resumed session, or is an `execute` call that names no
  command. One answer per request: the buttons stay off until the request leaves the list, or 75 s pass with the computer not having taken it. A lost
  connection under an answer is told as unconfirmed, never as not sent. No `channel` is sent (that is the alert's), and typed text never answers a request.
- **Voice input paths** (`src/voice/`) — the cloud by default; "Transcribe on this device" (secure store, read on every
  press by `createDictationRouter`) switches to the phone's recognizer. There is NO fallback between them: an on-device
  press that cannot be served shows a message and records nothing, and a setting that cannot be read records nothing.
  On-device means `requiresOnDeviceRecognition: true`, Android 13+ only (older Android merely prefers offline), and the
  module's own iOS check (58.2.0 and later set `requiresOnDeviceRecognition` unconditionally and fail up front when the
  recognizer cannot run on the device), which replaced our pnpm patch. Re-check this on every upgrade of the module. The recognizer is one per app (`createRecognizerLock`): an aborted
  recognition holds it ("draining") until its `end`, heard by an app-wide listener, so a late end never closes a newer press.
- **Push registration** (`src/notifications/`; read [the reference](../../docs/agents/mobile.md) before a change) — the Expo push token is registered on
  sign-in, a CHANGED token and return to the front; the system prompt shows only after a sent message. The token is never logged; sign-out closes the
  gate, then releases the token before the grant is revoked. A push carries a generic alert and ids only. A host permission's Approve reads the pending
  request when tapped, sends its allow-once option with `channel: "push-action"`, and never for a command (`HOST_COMMAND`); a failed answer is told once
  (`host-answer-failed.ts`: open the chat, whose card answers it), an unconfirmed one is never called not sent, and a tap is answered once per run.
- **Project writes after a reconnect** (`useProjectConfirm`, same reference) — a resumed subscription does not clear `canWrite`: a project screen reads its
  own project once per refresh tick and per minted token while it waits, with `primary: true`. Sub-agent questions in a chat and a project's "Servers and
  apps" screen: `docs/agents/mobile-sub-agent-questions-and-tools.md`.
- **Hardware Enter** (`src/chat/hardware-enter.ts`, same reference) — a send needs the wrapper's submit AND the field's newline within
  `ENTER_PAIR_WINDOW_MS`; either alone sends nothing. The keyboard dependency is patched and needs a native build.
