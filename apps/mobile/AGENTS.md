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
  The words are per-language tables (`text.ts`, `pickByLocale`); a count follows a colon, never a plural phrase. **Settled** (`src/chat/settled.ts`) — a read-only group at the end of the list, folded by default, by the web's own rule (`isSettledThread` in client-runtime). It needs the person's setting and `getResumableThreadIds`, read beside the first page; a failed or partial read settles nothing. A row carries what the rule reads in `settle`, set on live rows only and never saved, so the saved copy never settles a chat.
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
- **Stop** (`src/chat/use-stop-reply.ts`) — shown while `getActiveStreamForThread` answers a stream; cloud: `stopRun`, computer turn (`hostState`): `cancelHostTurn`, both with the `streamId` on screen; a group chat (`stopRun` refuses it): `stopGroupTurn`. It takes Send's place (Send stays only while it can send typed text). A stopped stream ends `done`. Media runs are no stream: not stopped here.
- **A coding agent's form questions** (`src/chat/host-questions/`) — while the chat's reply is a computer's turn (`useStopReply().isHost`), `getHostQuestions` is followed and each waiting question is a card above the message box. Drafts, errors and send marks live in `useHostQuestions` at the screen, keyed by request id (never in a card), so they outlive the live query and the app going to the background; a card's state goes when its question leaves the list. The rules are the backend's (`@neore/backend/acp/question-draft` over `question-answers`, shared with the web card). The one call is `answerHostQuestion` with `onlineOnly: true`, behind the `approve` write control; a refusal (`secret`, `too_long`, `not_waiting`, `offline`, `outdated`, `busy`) or a thrown error is words under the form and keeps what was typed; a taken answer whose question still waits after 75 s opens again. The phone passes no unlock proof (it has no unlock flow), so a locked chat shows none, and a refusal of the chat clears the cards. The alert for a question is an `ask_user` push: it opens the chat and has no Approve or Deny (it carries no approval or host request id). The saved reply's `hostQuestions` ride on the screen's rows (`toRow`) and are shown read-only; the offline copy does not hold them. No date picker is installed, so a date or date and time is a typed field that says its form (`YYYY-MM-DD`, `YYYY-MM-DD HH:mm`). Words: `host-questions/text.ts`.
- **Voice input paths** (`src/voice/`) — the cloud by default; "Transcribe on this device" (secure store, read on every
  press by `createDictationRouter`) switches to the phone's recognizer. There is NO fallback between them: an on-device
  press that cannot be served shows a message and records nothing, and a setting that cannot be read records nothing.
  On-device means `requiresOnDeviceRecognition: true`, Android 13+ only (older Android merely prefers offline), and the
  module's own iOS check (58.2.0 and later set `requiresOnDeviceRecognition` unconditionally and fail up front when the
  recognizer cannot run on the device), which replaced our pnpm patch. Re-check this on every upgrade of the module. The recognizer is one per app (`createRecognizerLock`): an aborted
  recognition holds it ("draining") until its `end`, heard by an app-wide listener, so a late end never closes a newer press.
- **Push registration** (`src/notifications/`) — the EXPO push token (`getExpoPushTokenAsync`, project id from
  `EAS_PROJECT_ID`; Android also needs `google-services.json`, `GOOGLE_SERVICES_JSON`) is registered with the phone's
  language (`languageTag`: language, script, region only) on every sign-in, token rotation and return to the front
  (at most once a minute after one that went through, `createForegroundGate`), silently when permission was already
  given. A token event registers only when the token changed (`createTokenChangeFilter`): fetching the token fires the
  same event, so registering on every event would loop. The server gives a token to whoever registered it last, so the foreground registration is what takes a phone back
  after someone else registered its token. The system prompt shows only after the person sends a message
  (`offerPhonePush`), once per sign-in, and only when the server has push on. The token is never logged. Sign-out
  closes the registration gate (`pushRegistrations`), lets registrations in flight settle, then releases the token
  (bounded to 5 s) before the grant is revoked, since the release needs the sign-in. The server also sends only while
  the registering session lives, so a failed release still stops the pushes once the revoke lands. Pushes carry only a generic alert and ids, except for an Android phone whose registration says `buildsAlert` (set only while its background task, `PHONE_PUSH_TASK`, is registered): that phone gets a data-only push, and its task builds the alert (`src/notifications/background-task.ts`, `push-content.ts`). Tool approvals stay notification-style on every phone, and so does a host-run chat's permission alert (categories `host_permission` and `host_permission_deny_only`, `hostRequestId` in the data): Deny declines that request, Approve reads the chat's pending requests when tapped and sends that request's allow-once option through `answerHostPermission` (`host-permission-answer.ts`, with `channel: "push-action"`), and never for a request that carries a `command` or that the agent called an `execute` tool (`HOST_COMMAND`). A request gone by then, a refusal (a chat locked since the alert, `FORBIDDEN`, included) or a command throws a coded error and the app says over itself that the answer was not sent (`host-answer-failed.ts`, in the phone's language: answer on the computer or the web); an answer call that failed without a server refusal (a lost connection) says it could not be confirmed instead (`HOST_ANSWER_UNKNOWN`: the server queues the call before it replies, so it may have gone through). A removed listener shows no notice, and Approve sends nothing once its account is no longer the signed-in one (`answerHostPermission`'s `isCurrent`, asked after the pending read and before the answer). The phone has no screen that answers a host request, so there is no retry in the app, only a new tap. A tap handled by a running listener, answered or failed, is not answered again by a later listener of the same run (`replayed`), since Expo returns the last response again.
- **Project writes after a reconnect** (`src/projects/use-projects.ts` `useProjectConfirm`, `confirm-project.ts`) — the
  write controls wait for `canWrite`, which a live subscription clears only by answering rows; a reconnect that only
  resumes it never does. So a project screen reads its own project once per refresh tick and once per minted token while it
  waits (a tick can come before the renewal lands). Answered → `reportRead("succeeded")`; refused → the screen stays blocked and shows the error; a project the answer says is missing still counts as answered, but its new-chat control stays off until a newer live answer (the read is `primary: true`: a lagging replica must not say a project is gone);
  a network failure, a timeout or an unauthorized read reports nothing. Upstream: `docs/agents/lunora-upstream.md`. Sub-agent questions in a chat and a project's "Servers and apps" screen (both online-only writes): `docs/agents/mobile-sub-agent-questions-and-tools.md`.
- **Hardware Enter** (`src/chat/hardware-enter.ts`, `chat-composer.tsx`) — the message box is `K.Input` from `react-native-external-keyboard`
  with `submitBehavior="newline"` (so the on-screen Return key and focus stay as they were). On a hardware Enter without Shift the
  wrapper reports a submit (with the field's text at the key press) AND the field still inserts a newline. Android reports the
  submit first, so a newline that arrived earlier is Shift+Enter text and never pairs; the iOS order is unknown, so there a newline
  that came first and matches the submit's text also pairs. A send happens only on such a pair within `ENTER_PAIR_WINDOW_MS`, and the
  newline is then not kept, nor is one that trails an already sent text (a blocked or empty Enter drops it too, losing no text). A
  submit alone (composed text confirmed) sends nothing; a newline alone (Shift+Enter) is text. The dependency is patched
  (`patches/react-native-external-keyboard@2.0.2.patch`: no submit from an Android soft keyboard's key event or from iOS marked text). It
  needs a native build (runtime version policy `fingerprint`: no OTA); `supportsTablet` is off, so no iPad focus effects.
