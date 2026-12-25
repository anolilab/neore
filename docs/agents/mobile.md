# MOBILE APP — REFERENCE

The rules are summarized in `apps/mobile/AGENTS.md`, which agents load automatically; this file holds the reasoning and detail. Paths are relative
to `apps/mobile` unless they start with a top-level folder.

## NOTIFICATIONS, KEYBOARD AND RECONNECT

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
  the registering session lives, so a failed release still stops the pushes once the revoke lands. Pushes carry only a generic alert and ids, except for an Android phone whose registration says `buildsAlert` (set only while its background task, `PHONE_PUSH_TASK`, is registered): that phone gets a data-only push, and its task builds the alert (`src/notifications/background-task.ts`, `push-content.ts`). Tool approvals stay notification-style on every phone, and so does a host-run chat's permission alert (categories `host_permission` and `host_permission_deny_only`, `hostRequestId` in the data): Deny declines that request, Approve reads the chat's pending requests when tapped and sends that request's allow-once option through `answerHostPermission` (`host-permission-answer.ts`, with `channel: "push-action"`), and never for a request that carries a `command` or that the agent called an `execute` tool (`HOST_COMMAND`). A request gone by then, a refusal (a chat locked since the alert, `FORBIDDEN`, included) or a command throws a coded error and the app says over itself that the answer was not sent (`host-answer-failed.ts`, in the phone's language: open the chat, whose card answers it); an answer call that failed without a server refusal (a lost connection) says it could not be confirmed instead (`HOST_ANSWER_UNKNOWN`: the server queues the call before it replies, so it may have gone through). A removed listener shows no notice, and Approve sends nothing once its account is no longer the signed-in one (`answerHostPermission`'s `isCurrent`, asked after the pending read and before the answer). The alert's own answer is not retried: the chat's card (`chat/host-permissions/`) is where to answer again. A tap handled by a running listener, answered or failed, is not answered again by a later listener of the same run (`replayed`), since Expo returns the last response again.
- **Project writes after a reconnect** (`src/projects/use-projects.ts` `useProjectConfirm`, `confirm-project.ts`) — the
  write controls wait for `canWrite`, which a live subscription clears only by answering rows; a reconnect that only
  resumes it never does. So a project screen reads its own project once per refresh tick and once per minted token while it
  waits (a tick can come before the renewal lands). Answered → `reportRead("succeeded")`; refused → the screen stays blocked and shows the error; a project the answer says is missing still counts as answered, but its new-chat control stays off until a newer live answer (the read is `primary: true`: a lagging replica must not say a project is gone);
  a network failure, a timeout or an unauthorized read reports nothing. Upstream: `docs/agents/lunora-upstream.md`.
- **Hardware Enter** (`src/chat/hardware-enter.ts`, `chat-composer.tsx`) — the message box is `K.Input` from `react-native-external-keyboard`
  with `submitBehavior="newline"` (so the on-screen Return key and focus stay as they were). On a hardware Enter without Shift the
  wrapper reports a submit (with the field's text at the key press) AND the field still inserts a newline. Android reports the
  submit first, so a newline that arrived earlier is Shift+Enter text and never pairs; the iOS order is unknown, so there a newline
  that came first and matches the submit's text also pairs. A send happens only on such a pair within `ENTER_PAIR_WINDOW_MS`, and the
  newline is then not kept, nor is one that trails an already sent text (a blocked or empty Enter drops it too, losing no text). A
  submit alone (composed text confirmed) sends nothing; a newline alone (Shift+Enter) is text. The dependency is patched
  (`patches/react-native-external-keyboard@2.0.2.patch`: no submit from an Android soft keyboard's key event or from iOS marked text). It
  needs a native build (runtime version policy `fingerprint`: no OTA); `supportsTablet` is off, so no iPad focus effects.

## OFFLINE CACHE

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

## COLLECTIONS

- **Collections** (`src/chat/collections/`) — a person's own chats filed under a name, from `getThreadListData`'s `threadCollections`
  and `collectedThreads` (a member can sit past the page). The saved copy holds each chat's `collectionId`, `awaitingInput`,
  `lastReplyAt`, `lastViewedAt`, `snoozedUntil`, `inputNeededUntil` and the collection list (`cached_collections`, replaced whole by each live answer,
  an older read refused by its stamp); schemas 3 and 4 add the columns to a saved file and keep its chats. A chat renders once, inside
  its section; one whose collection is unknown renders plain. The header's state (`collectionStatusOf` from client-runtime over
  `memberStateOf`) is shown only after a live read, never from the saved copy, and reads each root alone (no descendants are
  loaded). Every collection write is one `onlineOnly: true` call (charged once), offered only while `canWrite`; "Archive all"
  always asks first and changes nothing before the answer, "Restore all" is offered for 10 s and only when it archived a chat.
  The collection's members ride the FIRST read of the list only (a later page that carried them would end the read-through of
  archived pages early), and that read clears `collection_id` of every saved chat it does not list (`unfileThreads`): taking a chat
  out moves no stamp, so a plain save could not. Only the chats on screen can be picked (a folded collection's are not).
  The words are per-language tables (`text.ts`, `pickByLocale`); a count follows a colon, never a plural phrase.

## FORM QUESTIONS

- **A coding agent's form questions** (`src/chat/host-questions/`) — while the chat's reply is a computer's turn (`useStopReply().isHost`), `getHostQuestions` is followed and each waiting question is a card above the message box. Drafts, errors and send marks live in `useHostQuestions` at the screen, keyed by request id (never in a card), so they outlive the live query and the app going to the background; a card's state goes when its question leaves the list. The rules are the backend's (`@neore/backend/acp/question-draft` over `question-answers`, shared with the web card). The one call is `answerHostQuestion` with `onlineOnly: true`, behind the `approve` write control; a refusal (`secret`, `too_long`, `not_waiting`, `offline`, `outdated`, `busy`) or a thrown error is words under the form and keeps what was typed; a taken answer whose question still waits after 75 s opens again. The phone passes no unlock proof (it has no unlock flow), so a locked chat shows none, and a refusal of the chat clears the cards. The alert for a question is an `ask_user` push: it opens the chat and has no Approve or Deny (it carries no approval or host request id). The saved reply's `hostQuestions` ride on the screen's rows (`toRow`) and are shown read-only; the offline copy does not hold them. No date picker is installed, so a date or date and time is a typed field that says its form (`YYYY-MM-DD`, `YYYY-MM-DD HH:mm`). Words: `host-questions/text.ts`.
