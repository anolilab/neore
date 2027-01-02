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
  the registering session lives, so a failed release still stops the pushes once the revoke lands. Pushes carry only a generic alert and ids, except for an Android phone whose registration says `buildsAlert` (set only while its background task, `PHONE_PUSH_TASK`, is registered): that phone gets a data-only push, and its task builds the alert (`src/notifications/background-task.ts`, `push-content.ts`). Tool approvals stay notification-style on every phone, and so does a host-run chat's permission alert (categories `host_permission` and `host_permission_deny_only`, `hostRequestId` in the data, titled Decline and Allow once): Decline declines that request, Allow once reads the chat's pending requests when tapped and sends that request's allow-once option through `answerHostPermission` (`host-permission-answer.ts`, with `channel: "push-action"`), and never for a request that carries a `command` or that the agent called an `execute` tool (`HOST_COMMAND`). A request gone by then, a refusal (a chat locked since the alert, `FORBIDDEN`, included) or a command throws a coded error and the app says over itself that the answer was not sent (`host-answer-failed.ts`, in the phone's language: open the chat, whose card answers it); an answer call that failed without a server refusal (a lost connection) says it could not be confirmed instead (`HOST_ANSWER_UNKNOWN`: the server queues the call before it replies, so it may have gone through). A removed listener shows no notice, and Allow once sends nothing once its account is no longer the signed-in one (`answerHostPermission`'s `isCurrent`, asked after the pending read and before the answer). The alert's own answer is not retried: the chat's card (`chat/host-permissions/`) is where to answer again. A tap handled by a running listener, answered or failed, is not answered again by a later listener of the same run (`replayed`), since Expo returns the last response again.
- **Project writes after a reconnect** (`src/projects/use-projects.ts` `useProjectConfirm`, `confirm-project.ts`) — the
  write controls wait for `canWrite`, which a live subscription clears only by answering rows; a reconnect that only
  resumes it never does. So a project screen reads its own project once per refresh tick and once per minted token while it
  waits (a tick can come before the renewal lands). Answered → `reportRead("succeeded")`; refused → the screen stays blocked and shows the error; a project the answer says is missing still counts as answered, but its new-chat control stays off until a newer live answer (the read is `primary: true`: a lagging replica must not say a project is gone);
  a network failure, a timeout or an unauthorized read reports nothing. Upstream: `docs/agents/lunora-upstream.md`.
- **Return to the front** (`src/offline/return-signal.ts`, `resume-tick.tsx`, `src/lib/wake-client.ts`) — `OfflineProvider` owns one signal. On background → active (not inactive → active: a system sheet or the app lock's prompt is no return) and on a change of network type or connection while the app is in front (`createNetworkChangeFilter`: the system also reports on start and on every change of signal, and those are no change), it has the live client reopen a socket waiting out its reconnect delay, then raises `ResumeContext` once after 500 ms, at most once per 5 s. Nothing is scheduled in the background, and a signed-out phone does nothing. While the app is offline the wake still runs but no read is scheduled, and a read that finds the app offline when it is due is dropped: the reconnect's own read (`refreshTick`) covers it, so a dead socket does not read twice. Only the chat list and a chat read it, through `useResumeTick`, which moves only while its screen is focused and catches up when it is shown again: `refreshTick` feeds every screen in the stack and stays for reconnects. The read keeps the rows on screen (no spinner) and is the screens' ordinary load. The client's own wake listens to `document`, which React Native lacks, and is not public: `wakeConnections` is called by name and `wake-client.test.ts` fails if an update drops it. A socket that looks open but is dead is still closed only by the client's heartbeat (`heartbeatIntervalMs`, 30 s; it closes after 2.5 silent intervals).
- **Hardware Enter** (`src/chat/hardware-enter.ts`, `chat-composer.tsx`) — the message box is `K.Input` from `react-native-external-keyboard`
  with `submitBehavior="newline"` (so the on-screen Return key and focus stay as they were). On a hardware Enter without Shift the
  wrapper reports a submit (with the field's text at the key press) AND the field still inserts a newline. Android reports the
  submit first, so a newline that arrived earlier is Shift+Enter text and never pairs; the iOS order is unknown, so there a newline
  that came first and matches the submit's text also pairs. A send happens only on such a pair within `ENTER_PAIR_WINDOW_MS`, and the
  newline is then not kept, nor is one that trails an already sent text (a blocked or empty Enter drops it too, losing no text). A
  submit alone (composed text confirmed) sends nothing; a newline alone (Shift+Enter) is text. The dependency is patched
  (`patches/react-native-external-keyboard@2.0.2.patch`: no submit from an Android soft keyboard's key event or from iOS marked text). It
  needs a native build (runtime version policy `fingerprint`: no OTA); `supportsTablet` is off, so no iPad focus effects.

### The chat on screen

An alert is left out, banner, list and sound, when its chat is on screen and shows what it is about (`isSeenInChat` in `push-registration.ts`). The chat screen names itself
(`useChatOnScreen`), and `isChatOnScreen` also asks that the app is `active` and the app lock does not cover it. Both ways an alert can show ask it: the handler of expo-notifications
(`phone-push.ts`; Android's alert for a data-only push passes it too) and the background task before it fetches the text (`push-content.ts`), so its placeholder, which names no chat, is not shown either.

The push says itself whether the chat shows it (`shownInChat`, `backend/lunora/notifications/phone-delivery.ts`): a finished run's reply, and a coding agent's permission request or question, which has its
card. The phone has **no card** for a cloud run's tool approval, question or secret request, a command that waits, a teammate's held message, a pull request's news or a failed run: those keep their
alert over the open chat, since nothing else on the phone tells of them. A push from a server that does not send the mark keeps its alert as well. Whoever adds such a card marks its type on the server.

## OFFLINE CACHE

- **Mobile offline cache** (`apps/mobile/src/offline/`, mobile-acp-and-remote-control.md §3.5) — read-only
  `expo-sqlite` copy of the thread list, the last 50 messages of the 20 newest threads, and host/worker status. Every
  row has `syncedAt`; every upsert is guarded in SQL (`updated_at`, then `synced_at`) and `mergeRows` keeps the newer
  copy and drops nothing, because a row absent from either side proves no deletion (eviction by the caps is not a
  delete either). There is deliberately no outbox (nothing saved is ever sent by the app itself): offline, `write-gate.ts` disables the composer, send,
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
  **What is a copy of nothing** (`chat_drafts`, `unsent_prompts`, the recent searches in `kept_meta`) lives in a second file, `neore-kept.db`, attached to the
  same connection as `kept` (`database.ts`): the system deletes the cache directory when space is short, and Android's "Clear cache" does too. Its folder comes
  from the local Expo module `modules/no-backup-folder`, since neither expo-file-system nor expo-sqlite offers one: Android's `getNoBackupFilesDir()`, which Auto
  Backup skips even when a rule includes it, and on iOS `Library/Application Support/no-backup` with `isExcludedFromBackup` on the folder, set again on every
  launch. Apple calls that value guidance to the system, not a guarantee, and offers no other persistent place outside backups. The file names its account itself
  (`kept_meta.owner`), because the cache beside it can be gone when another account binds. No transaction writes both files: SQLite undoes a half-written pair
  through a journal beside the cache file, which the system may delete. Rows an older version left in the cache file move at a start: copied in one transaction, dropped
  after, so an app killed in between copies again. **When the second file does not open** (`kept-file.ts`), the saved chats and the sign-out must not suffer. It is attached
  and read through (`quick_check`) in the cache's set-up. One that is no database or has a damaged page is deleted and made anew. Anything else (locked, a full disk, no
  folder) deletes nothing: an empty `kept` in memory takes its place until the next start, so only the drafts are missing. What an older version left in the cache file
  is used there meanwhile, since an unqualified table name finds the cache file's first. A sign-out deletes the file when it cannot empty it, also when the cache file
  itself does not open. A change of `KEPT_SCHEMA` needs a step that keeps the rows, never a drop. `loadSavedIds` names the chats with a
  draft too, so a chat deleted or locked while the cache was empty still takes its draft along. The module needs a native build (`fingerprint`: no OTA).
  **Unsent words** (`chat_drafts`, `saved-draft.ts`, `use-saved-draft.ts`): the message box is kept per chat under its thread id, and a new chat
  has the one slot `new` (a chat reopened from a returned prompt, and a share's box, keep none). Written once per second at most, at once when the box
  is emptied (a send that started, or a delete), and on background and leave; restored only into an empty box. They go with the chat like its
  messages (`forgetThreads`, `pruneThreads`: refused, locked, deleted), with the account at sign-out, and are never written for a refused chat.
  The text written is `DraftSecrets.forStorage`: every secret as a token, no value, so after a restart a token reads as a missing secret and Send
  asks first. Words that are already a returned prompt of the chat are not restored.

### Launch reads

`index.ts` imports `src/launch/start-launch-reads.ts` FIRST, so the keychain and SQLite work on the phone's own threads while the rest of the bundle (every route, since expo-router loads them all) is evaluated; a statement in the body of `index.ts` would run only after that. `launchReads` (`phone-launch-reads.ts`) reads the stored user, and only once that names an account opens the offline copy for it (`bindOwner`: the migration, the second file, the owner). `AuthProvider`'s first mount takes the user once (`takeStoredUser`); `OfflineProvider` is unchanged, since its own `bindOwner` queues behind the early one and is the fallback when that failed. No saved chat is read or held before its account is known or before the lock opens: the list still reads its rows itself, from a database that is already open, so a chat forgotten meanwhile (locked, refused, a sign-out) can never be drawn from an earlier read. A result is handed over ONCE: a failed, missing or spent early read is the normal read, so a sign-in after a sign-out never gets an earlier account's. An early read older than `EARLY_READ_MAX_AGE_MS` (10 s) is not used: an Android push starts the process with no screen, its work may clear a revoked sign-in, and the app may be opened minutes later. That start also opens the database, with no chat read.

### Reading ahead

`apps/mobile/src/offline/read-ahead.ts`, wired by `src/chat/use-thread-read-ahead.ts` into the list (`app/index.tsx`). Before this, only the chat screen saved a chat's messages, so a reply that finished elsewhere opened on an empty screen and a request. After a live read of the list has been shown and its settled group is in, the phone reads the newest page (the server caps it at 20 messages) of a few chats and saves it, so opening one paints its text from the saved copy at once and then updates as before.

- **Which.** Among the ten most recent chats of that read (the cache keeps messages for the newest 20, `MAX_THREADS_WITH_MESSAGES`): `memberStateOf` says `unread` (so not running, asking, errored, archived, snoozed or locked, and no in-flight status, `isInFlight`), the row came from that read and not from the saved copy, and the saved copy is not current (its newest `syncedAt` is not before the chat's `updatedAt`/`lastReplyAt`). At most 3 cost a request per list read, one at a time, most recent first; a chat whose copy is current costs none.
- **Same read and save as the chat screen** (`readThreadMessages`, `toRow` and `fetchMessagePage` in `chat/thread-messages.ts`): rows are stamped with the moment the read STARTED, a refused chat (locked, deleted, in the trash, no longer shared) is forgotten like the screen forgets it, the size limits and the eviction by recency apply. One difference, `mayKeep`: a page that holds none of the messages already saved is not saved, since it would sit beside the older copy with no mark of the messages between (only the chat screen's own read marks a hole). That chat is read by the screen when opened.
- **When not.** Never in the background (`AppState` not `active`), offline, while another screen covers the list, with a chat list action under way (picking, a batch), on cellular or any network `expo-network` cannot call Wi-Fi or Ethernet (`canReadOnNetwork`). The phone cannot see a metered Wi-Fi or the system's data saver with what is installed, so those are not honoured. A person's tap comes first: covering the list (`useIsFocused`) drops the read under way, whose answer saves nothing (the request itself still completes), and nothing starts while the list is covered, so a list read that lands under an open chat reads nothing. Sign-out or another account stops it the same way.
- **No retry.** A failure ends the pass and is not reported (`reportRead` would flip the app offline and feed `refreshTick`); the next list read tries again. A chat read once is remembered per content (`updatedAt`, `lastReplyAt`) for the run of the app (a page `mayKeep` rejected is fetched again at the next launch), so the re-read of the list on a return to the front (`return-signal.ts`) starts nothing for the same list, and a pass still under way is never started a second time.
- **What it does not touch.** `getThreadUIMessages` is a plain query (no write, no activity stamp). The unread mark is the chat screen's `markThreadViewed`, asked only when the chat is seen on screen, so the chat keeps its place and its notification until then.
- **Cost.** Per list read: 0 requests when nothing qualifies, at most 3 otherwise. Estimates, not measured on a real chat: a page of 20 text messages is about 10 KB (short), 26 KB (typical) or 69 KB (long answers) decoded, a fifth of that after gzip; the backend's `transfer-budget.test.ts` fixture (a tool-heavy chat whose tool outputs are left out) measures about 2 KB decoded, 0.7 KB gzip. The same page is read when the chat is opened, so for a chat that gets opened the bytes move earlier rather than add.

### Messages that did not go out

`chat/returned-prompts.ts` holds one record of each message: `sending` from before its first request, `settled` once that failed (an item above the message
box), `resending` while a resend is out. The store alone changes or drops a record. `chat/unsent-keeper.ts` copies the records into `unsent_prompts` after each
change, one write after another from the store as it is by then, and never drops a row by itself; the cache does not either.

- **Order.** The request waits for the write, and the write for a cache that is still opening: a message that was sent and then forgotten could be sent again
  under another id. A phone that cannot write holds no send up. The keeper is bound before the screens read the cache, so the saved draft of the same words is
  not restored beside its message, and a sent draft is removed only after the write.
- **After a kill** the messages are shown again and wait for their person. One that was out reads "may have been sent", and its Resend uses the id it went out
  under, which the server remembers for a year (`duplicate: true`). The id is bound to the whole request, its model included, so the record keeps the `model`:
  an update that changes the default would else be refused with `CLIENT_MESSAGE_ID_REUSED`, and the next Resend would save a second message.
- **What goes.** All of them at sign-out (`unsentKeeper.signOut`, which also stops a read of the phone still under way) and with another account; those of a chat
  that is refused, locked, deleted or in the trash. The server may have saved a new chat's lost message into a chat the phone never heard of: after every list
  read `followSavedStart` asks where it is and links it, or drops it with its chat. In the trash too: the message is in that chat, and restoring it shows it.
- **What is not written.** A message in which the detector finds a secret, or over `MAX_KEPT_PROMPT_CHARS` (`memoryOnly`: a token would not be the message), all
  but the newest `MAX_UNSENT_PROMPTS`, and what the disk refuses. Each says that it is gone when the app is closed (`kept`). None is kept past
  `UNSENT_PROMPT_TTL_MS`, 30 days from its first send.
- **Files** are kept by the ids of their uploads, which the server deletes after a day when no message names them (`UNTOUCHED_FILE_RETENTION_MS`). "Remove files"
  keeps the text as an item, which gets a new id when it is sent. It is not offered while the message may have been sent: the server answers "File not found"
  only for a message it never saved, and that answer brings the button. A file that was not uploaded yet stays with the message box and is lost with it.

## COLLECTIONS

- **Collections** (`src/chat/collections/`) — a person's own chats filed under a name, from `getThreadListData`'s `threadCollections`
  and `collectedThreads` (a member can sit past the page). The saved copy holds each chat's `collectionId`, `awaitingInput`,
  `lastReplyAt`, `lastViewedAt`, `snoozedUntil`, `snoozePullRequestSince`, `inputNeededUntil` and the collection list (`cached_collections`, replaced whole by each live answer,
  an older read refused by its stamp); schemas 3, 4 and 5 add the columns to a saved file and keep its chats. A chat renders once, inside
  its section; one whose collection is unknown renders plain. The header's state (`collectionStatusOf` from client-runtime over
  `memberStateOf`) is shown only after a live read, never from the saved copy, and reads each root alone (no descendants are
  loaded). Every collection write is one `onlineOnly: true` call (charged once), offered only while `canWrite`; "Archive all"
  always asks first and changes nothing before the answer, "Restore all" is offered for 10 s and only when it archived a chat.
  The collection's members ride the FIRST read of the list only (a later page that carried them would end the read-through of
  archived pages early), and that read clears `collection_id` of every saved chat it does not list (`unfileThreads`): taking a chat
  out moves no stamp, so a plain save could not. Only the chats on screen can be picked (a folded collection's are not).
  The words are per-language tables (`text.ts`, `pickByLocale`); a count follows a colon, never a plural phrase.

## FORM QUESTIONS

- **A coding agent's form questions** (`src/chat/host-questions/`) — while the chat's reply is a computer's turn (`useStopReply().isHost`), `getHostQuestions` is followed and each waiting question is a card above the message box. Drafts, errors and send marks live in `useHostQuestions` at the screen, keyed by request id (never in a card), so they outlive the live query and the app going to the background; a card's state goes when its question leaves the list. The rules are the backend's (`@neore/backend/acp/question-draft` over `question-answers`, shared with the web card). The one call is `answerHostQuestion` with `onlineOnly: true`, behind the `approve` write control; a refusal (`secret`, `too_long`, `not_waiting`, `offline`, `outdated`, `busy`) or a thrown error is words under the form and keeps what was typed; a taken answer whose question still waits after 75 s opens again. Each card counts down to the question's end on the phone's clock (`expiresAt` less the skew of the read's `now`), warns from five minutes on and announces a step, never a second; at zero it still sends, since only the computer ends a question. A first read that fails says so with "Try again". The phone passes no unlock proof (it has no unlock flow), so a locked chat shows none, and a refusal of the chat clears the cards. The alert for a question is an `ask_user` push: it opens the chat and has no Approve or Deny (it carries no approval or host request id). The saved reply's `hostQuestions` ride on the screen's rows (`toRow`) and are shown read-only; the offline copy does not hold them. No date picker is installed, so a date or date and time is a typed field that says its form (`YYYY-MM-DD`, `YYYY-MM-DD HH:mm`). Words: `host-questions/text.ts`.

## AN AGENT'S CHANGES

- **What the chat shows** (`src/chat/agent-changes/changed-files.tsx`) — under a reply of a computer's turn, its files with their counts (five, then "Show all files"). They ride on the live rows
  (`ShownRow.hostChanges`); the offline copy names its columns and has none for them, so a chat read offline shows the reply's text alone. A person the chat is shared with gets no list:
  `toRow` keeps the changes only on the reader's own replies, and `getAgentPatch` answers the owner alone.
- **The patch** (`agent-patches.ts`) — one store for the open chat's patches and the diff on screen. The chat screen empties it when it is left (`forget` in the effect that also stops its reads) or
  refused (`clearRefusedScreen`), and `auth-context.tsx` at every sign-out; an answer that lands later is dropped. A refusal of the patch itself asks `getGoneChats`, which records what is locked or
  deleted, and that clears the chat behind the diff. The route has no parameters, so neither a chat id nor a file's path is in navigation state or a crash report.
- **An older server** ignores `withoutPatches` and sends the patch with the page: it is used, and nothing is asked for. One without the query answers `FUNCTION_NOT_FOUND`: the files stay and the
  screen says the diff cannot be shown yet, with a retry.
- **The diff** (`diff-screen.tsx`, `file-diff.ts`) — a `FlatList` row per line, wrapped, over the rules shared with the web (`patch-lines`, `diff-comments` in client-runtime). A line over 2,000
  characters is cut and says by how many. A row's accessibility label says added, removed or neither with the line's number. The screen sets every colour itself, for light and dark.

## COMMENTS ON AN AGENT'S DIFF

- **Choosing** (`src/chat/agent-changes/selection.ts`, `diff-footer.tsx`) — a press on a line chooses it, a press on another one chooses up to it from the first; a line of another hunk starts anew. Each
  line is a button, so VoiceOver's double tap does the same, and the bar under the diff says what is chosen and moves the end line by line with controls of 44 pt. There is no gesture without a button.
- **The draft** (`diff-comments-store.ts`) — one a chat, in memory: up to 30 comments and the one box being written. Leaving the screen or the chat keeps both. Words in the box are never replaced: starting
  another comment opens the unfinished one and says so; only Cancel drops it. It goes at sign-out, and with a chat that is refused, which it hears from `returnedPrompts` whatever screen learned of it.
- **Sending** (`comments-draft.tsx`, above the message box) — the message is `composeDiffComments` of client-runtime, the web's own; a test on each side pins the same text. It goes through the chat's `send` as
  `isComments`, so the message box stays as it is, and a failed one is a returned prompt. Pressed again unchanged it is a resend under the same `clientMessageId`. The draft loses exactly the comments of a message when
  its start is answered (`accepted`), also when the returned prompt was resent instead. A comment that holds a secret blocks the send and is named. A message that did not go out is never
  written to the phone (`memoryOnly: "review"`), and one made of an earlier state of the draft goes when a changed draft is sent.
- **Not on the phone:** a review that was sent is shown as the plain message; changing it, and what changed since, are the web's.

## SENDING A MESSAGE

- **Sending a message** (`src/chat/start-send.ts`, `chat-api.ts`, `unsent-send.ts`):
    - One `clientMessageId` per composed message, sent on `/v1/chat` and reused on every retry: the server saves it once.
    - 409 `CHAT_START_IN_PROGRESS`: the first try is still saving. Wait and resend (past the server's 2-minute lease); not a failure. 409 `session_starting` (a computer's agent is still opening, perhaps because of this send; nothing was taken): the same, told in the row above the box, whose Cancel ends the tries (`tries` in the chat screen, apart from the send's own abort, so a try the server took first goes on) and gives the prompt back. While the agent loads a long chat (`loadsHistory`) the wait has no end of its own, and the row's Stop ends the load (`host-run/use-history-load.ts`).
    - A try with no answer (timeout, dropped connection, 5xx) is resent a bounded number of times under the same id.
    - 200 with `duplicate: true`: the first send's ids. Open that chat like any start.
    - 422 `CLIENT_MESSAGE_ID_REUSED`: show it, never retry, drop the id.
    - A message has ONE record from before its first request until the server has it or its person drops it (`returned-prompts.ts`: `sending`, `resending`,
      `settled`; only that store changes it). `unsent-keeper.ts` copies the records to the phone for 30 days; a secret is never written, nothing saved is
      sent by the app, and what the phone does not hold says so (see [Messages that did not go out](#messages-that-did-not-go-out)).
    - A send that fails leaves an item above the message box, per chat, never merged into the composer. Resend reuses the item's id (`clientMessageIdFor`) and
      `model`: the server binds the id to both. Sending its exact text from the box is a resend too, but only when exactly one item holds that text. The
      reason is on the item only. An unsaved chat has its own key until the server gives it a thread id; its items then follow it there (`move`).
    - A chat the server refuses (locked, deleted, in the trash) forgets its items, also one the server saved a new chat's lost message into (`followSavedStart`,
      after every list read), and a send settling after the refusal gives none back.
    - A send stopped before its first try sends nothing; sign-out ends the mint epoch before its first await (`runSignOut`).
    - Sign-out stops every send still retrying (`sendSessions`), clears the returned prompts, and sends stay closed until
      the next sign-in (a send begun mid-teardown is stopped at once). A stopped send moves no route, leaves its retry
      delay at once (`abortableSleep`), and changes nothing on the screen if its start answers anyway (`afterStart`).
    - A start with `streaming: false` (no `streamToken`) follows no stream: the chat's saved reply is read instead.
    - Match codes lower-cased: the gateway passes `/chat/start`'s SCREAMING_CASE, the public API uses snake_case. No returned prompt is polled for or resent by the app on its own: it waits for its person, and its resend is idempotent.

## A CODING AGENT'S PERMISSION REQUESTS

- **A coding agent's permission requests** (`src/chat/host-permissions/`) — followed (`getHostPendingPermissions`) only while the chat's live reply is a
  computer's turn (`useStopReply().isHost`, which the server never reports for a locked chat). The card shows the request whole and offers Decline and Allow
  once ("Start" for a plan), never an "always"; decline only when it was cut, came after outside content, is of a session loaded from a saved one (`restored`), is an `execute` call that names no
  command, or asks to leave plan mode with no plan (`planMissing`). Every text of the agent's (its tool, target, command, folder, plan and the name of its allow option) is shown with its hidden characters written out in place (`UnseenText`, `@neore/ai/utils/unseen-text`; past `MAX_UNSEEN_PIECES` the rest is one text with the marks written as codes, and the card says so), with one warning line, by the server's `hidesText`, that the Allow button carries as its hint. A chat Neore resumed itself (`resumed`) can be allowed: the card says that Neore does not know everything it read before, the Allow button carries it too, and the answer says so (`resumedShown`, without which the server refuses it). A plan is shown whole as plain text (`planBlocks`, marked before it is cut), and only a card that shows it sends
  `planShown`, without which the server refuses the allow. One answer per request: the buttons stay off until the request leaves the list, or 75 s pass with the computer not having taken it. A lost
  connection under an answer is told as unconfirmed, never as not sent. No `channel` is sent (that is the alert's), and typed text never answers a request.

## RECEIVING A SHARE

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

## FILES OF A MESSAGE

- **Files of a message** (`src/chat/attachments/`) — from a share, or picked with the "+" beside the message box (`use-add-files.ts`: the camera, the
  system's photo picker, which needs no permission, or its file picker, which offers every type because the file rules name the reason for a refusal).
  The choices are rows in the screen, not a sheet: iOS opens no picker while a sheet is closing. Send waits until what was picked is in the list
  (`adding`). A chat on a computer has no "+": `POST /hosts/send` takes text only. The pickers are native modules and need a native build; every
  plugin that sets `microphonePermission` must say the same words, since the last one wins, and `false` would take the permission from voice input.
  Files stay on the phone until Send, which uploads them one at a time through the backend's
  upload route with the phone's own bearer (`upload-file.ts`; the bytes go from disk through the native uploader) and then starts the chat
  with their `fileIds`. What goes out is the text as it stood at the press; words dictated meanwhile stay in the box. Cancel, and taking a
  file out, stop the upload at once and send nothing. One that fails sends nothing and stays to try again; a returned prompt keeps its `files`, and its resend names the
  same ones. The type rule is the web's (`attachmentContentType` in client-runtime). Types, sizes and the count come from `@neore/backend/upload-file-types` and `document-limits` (`file-rules.ts`), and the share
  settings in `app.json` are tested against them. A file is moved to the app's cache (`share-in/kept-files.ts`) and deleted once it
  uploaded, was removed, its chat was left or its account signed out; a launch deletes what an earlier run left. A photo is made
  ready first (`photo-plan.ts`, `prepare-photo.ts`): the server takes no HEIC, so one becomes a JPEG, and a heavy JPEG or PNG is made smaller.

## VOICE NOTES

- **Voice notes** (`src/chat/files/voice-player.ts`, `voice-note.tsx`) — played, not recorded, on the phone: the app always sends to one model, and that one hears no
  recordings. The phone has ONE player, outside the chat's list, so a note plays on when its message is scrolled away; another note, a dictation, leaving the chat, a refused
  chat, a sign-out and the background end it (a paused player too: the phone can start one again by itself, aloud if headphones were pulled out). A press fetches the recording into a folder of our own (`chatRecordings`: at most 8, gone with the pictures), and Play after a failure fetches it again.
  Each play sets the audio mode first: iOS mutes a player while the ringer is off unless `playsInSilentMode` is said, and a dictation changes the mode. A dictation frees
  the player before it opens the microphone (`quiet` in `createDictationRouter`), waits 150 ms if there was one (iOS switches the session off 100 ms after it falls silent), and
  Play stays off until the phase is `idle` or `failed` again, not until the release: a tap records on hands-free, and the phone's recognizer listens on for a moment. A note that does not start within 5 s counts as failed: while a call
  holds the phone's sound, a native `play()` does nothing and says nothing. What the note says is a marked text part
  (`isVoiceTranscript` in chat-ui): `voiceTranscriptOf` shows it below the player and `displayTextOf` leaves it out, while a saved row holds it in its text.
  None of this has run on a phone yet: check the ringer switch, a dictation right after a note, headphones pulled out, the volume after an on-device dictation, VoiceOver and TalkBack.

## VOICE INPUT

- **Voice input paths** (`src/voice/`) — the cloud by default; "Transcribe on this device" (secure store, read on every
  press by `createDictationRouter`) switches to the phone's recognizer. There is NO fallback between them: an on-device
  press that cannot be served shows a message and records nothing, and a setting that cannot be read records nothing.
  On-device means `requiresOnDeviceRecognition: true`, Android 13+ only (older Android merely prefers offline), and the
  module's own iOS check (58.2.0 and later set `requiresOnDeviceRecognition` unconditionally and fail up front when the
  recognizer cannot run on the device), which replaced our pnpm patch. Re-check this on every upgrade of the module. The recognizer is one per app (`createRecognizerLock`): an aborted
  recognition holds it ("draining") until its `end`, heard by an app-wide listener, so a late end never closes a newer press.
- **A press** (`dictation.ts`) — held, it records until the release; released within `TAP_MS` of the recording's start, or before the microphone was ready
  (the permission prompt takes the finger off), it records on hands-free, and the next press or Done ends it. A hardware Enter ends it too and sends nothing.
- **A cloud recording** (`use-voice-input.ts`) — up to 10 minutes. `getVoiceAllowance` is asked beside its start: a refusal stops it at once, and what is left of
  the day becomes its limit. Its length is the recorder's own (`getStatus`, read every 250 ms), not a timer's.
- **Leaving the app during one** — it goes on: `enableBackgroundRecording` in `app.json` (iOS `UIBackgroundModes: audio`, Android a microphone foreground service with a
  notification) plus `RECORDS_ON` in EVERY `setAudioModeAsync` call, or the Android recorder never lets go of its service. Four things follow. Android runs no JavaScript timer in the
  background, so the limit is the recorder's own (`record({ forDuration })`; a new one needs a pause first) and its end is heard by its event, not by the 250 ms watch. An ended recorder has no
  length, so it is worked out from when it was last seen. Nothing is sent from the background (`untilInFront`), and a send that leaving cut off goes out once more. After a call iOS
  resumes only when the system says so: `resume` does it on the return. With an app lock that asks every time, leaving ends the recording; the phone's own recognizer always ends (it hears only
  for the app in front). A finished recording waits in `kept-recordings` in the no-backup folder (`noBackupFolder`, as the drafts), named by chat and length (`kept-recordings.ts`; Android lets expo-file-system write there only where something is already, so a file is moved into the folder and then renamed; the app's start deletes what is older than a week), so a chat offers it again after the system ended the
  app; one cut off mid-recording cannot be read (its index is written at the end) and is lost.
  Needs a NEW NATIVE BUILD: the runtime version is the native fingerprint, so an update cannot bring it. Google Play asks for a declaration of the microphone foreground service,
  and Apple's review for the reason of the audio background mode. The notification's words ("Recording audio", "Stop") are expo-audio's own, in English. None of this has run on a phone yet.
- **Its way to the server** (`send-recording.ts`) — `POST /voice/transcribe` through the native uploader, straight from the file: an RPC body ends at 1 MiB, about three
  minutes. The answer is a 200 that begins with spaces (the uploader gives up after 60 silent seconds), so a failure can be in its body. The file is deleted when its
  text is in the draft, on Discard, when the chat is left, and, after a crash, at the next recording. The RPC `transcribeClip` stays on the server for older builds.
- **The phone's recognizer cut off** — its finals and the last words it had not made final go into the draft with the reason beside them; they cannot be asked for again.

## APP LOCK

- **The lock** (`src/app-lock/`) — `app-lock.ts` holds the rules without React or native modules; `phone-lock.ts` is the app's one lock over
  expo-local-authentication (biometrics, with the phone's passcode as the way around them) and the secure store; `app-lock-gate.tsx` draws it inside
  `AuthProvider`, above everything else. It asks at every launch, and on a return after the chosen time in the background. "Inactive" (the notification
  shade, Face ID's own prompt) is no absence. With "Immediately" it locks as the app leaves, so nothing shows on the return.
- **One prompt per launch and per return** (`isAskOwed`): closing Face ID makes the app active again, so asking on every "active" would loop. While the prompt
  is up, moves are ignored: Android's passcode screen is another activity, which reads as leaving the app.
- **A prompt that is left** — leaving the app with the setting's prompt up is an absence, recorded once the prompt has failed (`set`).
- **Hand-offs** — the camera, the pickers and permission prompts send an Android app to the background. `handOff` gives them two minutes (`HAND_OFF_MS`) whatever the
  delay is; wrap any new one.
- **What can open it** — the owner; a sign-out (offered on the lock, it empties the phone first); and a phone whose screen lock was removed, since removing it took the
  passcode and nothing is left to ask for. A clock that was set back counts as a long absence.
- **The app switcher** — the system hides the app itself (expo-screen-capture: a blur on iOS, `FLAG_SECURE` on Android, which also refuses screenshots), because the JavaScript
  cover can come too late. `READ_MEDIA_IMAGES`, which that module declares for a feature the app does not use, is blocked in `app.json`.
- **Behind the lock** — a dictation ends (its words are kept), and Approve or Deny on an alert waits for the unlock. Alerts still show: their text is the system's setting.
- Native modules and a Face ID text: a native build is needed. Not checked on a device: the prompt, both covers over an open sheet, the app switcher's picture.

## PULL REQUESTS

- **Pull requests** (`src/pull-requests/`, `app/pull-requests/`) — read from the Git host through the server's actions, on opening, on Refresh and on a reconnect; never polled, never saved to the device. Every read goes through `useHostRead`/`useHostPages`: only the newest read of the account on screen paints, a refusal for access clears what was shown, any other failure keeps it with its age. A pull request and its checks are ONE read (`readSnapshot`), so the checks are those of the commit on screen; a page read at another comparison is refused (`changed`). The host's name (`{host}` in `text.ts`) and what it can do come from the server's capability report; its text is shown as plain text.
  **Merge** (`merge-rules.ts`, `merge-panel.tsx`, `use-merge.ts`): two presses, the second in a confirmation that names the title and the target branch, is bound to the snapshot it was opened over (a newer read closes it) and takes a press only `CONFIRM_AFTER_MS` after it is shown (Android reports it shown before its fade ends). One call with that snapshot's comparison, never repeated; no answer is `unconfirmed`. `mergeBlock` has no override, and a pull request in a stack is merged on the web only, one whose stack cannot be read only on the host.
  **Files** (`files.tsx`, `review-rules.ts`): a diff is shown only at the comparison on screen; a conversation on no line of it (outdated, cut off) is listed apart, never dropped. Patches and placing come from `@neore/client-runtime`, as on the web.
  **Review** (`use-review.ts`, `review-api.ts`): the draft is the server's row the web edits too, followed live; writes run one at a time, a failed one keeps the typed text, one with no answer is `unconfirmed` and looks in the draft before it adds a comment again, and so does leaving the screen (`unsaved-text.ts`, by account, emptied on sign-out; a summary is also saved on the way out). A comment is written on the commit on screen; a draft comment goes under a line only on that commit's new side, any other is listed apart. Submit stores the typed summary first and posts what is stored, once. A reply, resolving and a viewed mark (`use-host-writes.ts`) are written on the host at once, one call per press; the screen shows them over its last read instead of reading the list again.

## SIGNING A CODING AGENT IN

`src/computers/sign-in/`, route `app/computer-sign-in.tsx`, entered from the computers screen. Same backend as the web (`devices/auth.ts`: `getAgentAuth`,
`checkAgentAuth`, `startAgentSignIn`, `cancelAgentSignIn`, `signOutAgent`); the pure mapping (which buttons an agent has, whether the computer takes a
sign-in at all, the https-only link, the fixed refusal and end codes) is `@neore/client-runtime` `agent-sign-in.ts`, and the web imports it too.

- **The switch.** The flag is `agent-sign-in-relay`, and every client (web, desktop app, phone) reads it from the server, so they cannot disagree. The phone's PostHog client is opted out with remote flags off (crash reports only,
  `posthog-client.ts`), and turning flags on would change what the app tells people it sends. So the phone asks the server: `getRelayFlags`
  (`devices/relay-flags.ts`, an action, signed in, `devices/flag` limit) evaluates the flag through `ctx.flags` for the caller's own id, the distinct id
  the web identifies PostHog with, and answers `{ agentSignInRelay, connectorSignInCard }` only (the phone reads the first). `useSignInRelay` shows the entry and the route when **the build value
  `EXPO_PUBLIC_AGENT_SIGN_IN_RELAY=true` OR the server says on**: the build value is an override for development and never switches anything off. The
  answer is asked when a screen using it opens, for another account and again on every refresh tick (a reconnect), kept in that screen's state only; a first read
  that fails, no token or a signed-out phone is off (fail closed), while a later failed read keeps what the account was told, so a screen in use does not switch itself off, and the route says "loading", not "not available", while the answer is out. The owner switches the rollout in PostHog, with no new build; the
  computer's own switch and the owner-only rule stay the backend's, and the backend does not check this flag when a sign-in starts (it gates the screen only).
- **No storage.** The answer (with the link and the agent's words while an attempt waits) is a plain read, every 15 s and every 2 s while a sign-in runs,
  held in the screen's state (the client's in-memory query cache aside, which no restart keeps); it never reaches the offline cache, a draft, a notification or a title. The route is keyed by account. Like the other screens it re-reads on `refreshTick` and reports a good read, which is what lets the write buttons on after a reconnect.
- **Runtime check owed:** `safeSignInLink` reads `URL` host, username and password; confirm them on a device (Node passes either way, and a failure would hide every link).
- **Link and words.** The host is shown first and the whole address is only in the button's accessibility label; the press checks it again (`openSignInLink`)
  and opens the system browser. The agent's capped words are shown whole as selectable text with "Copy or share" (the system share sheet: no clipboard module
  is installed, and a new native module needs a native build). Nothing writes to a login's input.
- **A method the computer does not allow** (a terminal login, anything off its list) has no button; the row says it is finished in the Neore app on the computer.
- **Not checked on a device:** a real sign-in round trip, and the system browser and share sheet on a phone.

## Commit and pull request from the phone

`src/chat/host-commit/`, mounted once in `app/chat/[threadId].tsx` (`HostCommitEntry`, a `headerRight` button and a sheet). The same action as the web's `features/chat/header/direct-commit.tsx`, by the same rules: `packages/client-runtime/src/host-commit.ts` holds the bounds, `changedPathsOf`, `commitMessageFits`, `refusalOf` and `commitStateOf` (the state of one commit from what the page holds), and the web imports them too. The hooks stay in each app.

- **The switch.** The flag is `direct-commit-pr`. The phone's PostHog client is opted out with remote flags off, so it asks the server: `getDirectCommitFlag` (`backend/lunora/acp/commit-flag.ts`, an action with no arguments, signed in, `devices/flag` limit) evaluates the flag through `ctx.flags` for the caller's own id, the one the web identifies PostHog with. `useIsDirectCommitOn` asks only for a chat on a computer (a cloud chat spends none of the `devices/flag` limit it shares with `getRelayFlags`), when the chat opens, for another account and on every refresh tick; a first read that fails, no token and a signed-out phone read as off, a later failed read keeps the account's answer. It only decides whether the control shows: `commitAndPush` does not read the flag. Deploy the backend before a phone build that has it, or the control stays hidden.
- **Who sees it.** `HostCommitEntry` renders only for a chat on a computer (`host.shown`, which is none for a cloud chat and for a chat the server refuses), and `useCanCommitThread` reads the chat through `useLiveThread` (`thread-menu/use-live-thread.ts`, the one live read of `getThread` that the chat's title menu uses too, which shows a locked chat as none): its owner, and not while it is locked. The header option is always set (`headerRight` is the button, or `undefined`), because a screen's options stay in place when `Stack.Screen` goes: a chat that stops qualifying loses the button and the sheet.
- **The files.** The sheet reads the chat's pages itself (`readChangedFiles`: `getThreadUIMessages` with `withoutPatches`, newest page first, at most `MAX_PAGES` of 20 messages) and keeps only the paths, by the web's `changedPathsOf`. A chat longer than that says its older messages were not read. The paths are the person's repository's: screen state only, never the offline copy, a draft or a notification.
- **One commit.** `useHostCommit`: `commitAndPush` as one `onlineOnly: true` mutation (never queued), then `getHostCommit` every `COMMIT_POLL_MS` until the computer answers or `COMMIT_WAIT_MS` have passed since the start (judged after a read, so a phone that was away still hears the answer). Three failed reads in a row make it `unknown`; the web's query client retries instead. Only `status.state === "done"` makes a commit "done", and only the computer's phrase makes it "failed". A `generation` counter drops the answer of a send, a stop or a pull request for an earlier commit, and one that comes after the screen was left. Stop is `cancelHostCommit` (`stopCommit`: `queued`, `over`, `refused` or `unreachable`): a stop the server did not queue says so (one may already be open), apart from a lost connection; a commit already made or a push already sent is not undone. Two presses in one render send one commit (`isStarting`, a ref).
- **The pull request.** `openCommitPullRequest` is an action: the title and description go to the backend, never to the computer. The sign-in problems (`expired`, `not_connected`, `unavailable`, with the host), the hourly limit and the backend's fixed messages are worded in `status-text.ts`; a host's own words are shown as they came. The link opens in the system browser only if it is a plain `https` address (`openSignInLink`).
- **Words.** `text.ts` (the sheet) and `reasons.ts` (the computer's fixed phrases, which `text.test.ts` pins to the backend's `COMMIT_REASONS` and the four messages of `openCommitPullRequest`) are per-language tables with English as the fallback. The refusals that read the same for a send and a commit (offline, locked, ended, outdated, a turn that still runs) are `host-run/text.ts`'s own words; a busy computer, a move and the rate limit are worded for the commit. The phone has no setting that names a host's merge request, so it says "pull request" in every host.
- **Screen readers.** iOS ignores live regions, so `useAnnounced` calls `announceForAccessibility` when the newest thing to say changes (`spokenOf`: the pull request's error, opened or opening, a stop not sent, else the commit's state; files that could not be read); Android reads the live regions and is not announced twice. A field's visible label is hidden from a reader, since the input carries the same name.
- **Not checked on a device:** the sheet's layout and keyboard handling, `presentationStyle="pageSheet"` on both systems, and VoiceOver and TalkBack reading the live region. Checked in tests with DOM stand-ins for the native components.

## Words added to a running turn

The phone's "Add to this turn" (`apps/mobile/src/chat/host-run/add-to-turn.ts`) is the web's, by the same rules (`packages/client-runtime/src/steer-words.ts`: one request id for the words and their retry, held words that may already be in the turn, what a refusal leaves in doubt, what a delivery says). It is offered in the open message box while a coding agent's turn is running on the computer (not only accepted: `hostStage: running`) and the chat's capability report (`getThreadCapabilities`, read live while the turn runs) says `followUp: steer`; a report that is loading or cannot be read offers nothing. It is a second action of `useComposerSecrets`, so a secret in the words is held out of them and reviewed with the same words and the same block as a send; the add that follows a review is judged again when it runs (turn over, write control off), and says so instead of doing nothing. A press sends one steer (`postHostMessage` with `steer: true`) keyed by the trimmed words; the box keeps the words until the backend has handed them to the computer, then takes off only what was sent. While the request is out the words stay in the box, but the draft kept for the chat leaves them out (`inFlightWords`), so leaving the chat mid-add never saves sent words as a draft; if the answer then refuses them they wait in the store. Words that may be in the turn already (a lost answer) go out again alone under their id on either button, wherever the box holds them (`hasHeld`, the web's `heldIn` rule), and editing the box away from them forgets the id. A refusal keeps the words and says why (a lost answer says the message may already be in the turn: a retry is the same message; a turn that is not running says so, in those words, since it may be one the computer has not started or whose agent stopped taking words). The call is read every 2 seconds while it is watched, by the same `settleDelivery` as the web (a turn that ended is read for a grace period more): the computer's word that the agent applied the words, will run them next as a message, or did not apply them is said once in a row above the box, which can be dismissed; a computer that reports nothing leaves the sender with nothing said. Words the computer never took live in the store (`returned`), not in the screen, so leaving the chat keeps them, and are offered back in a row above the box with why (`Put back in the box`, `Dismiss`): the phone's rule that a failed send is never merged into the composer holds, so the person puts them back, in the order they were sent (`mergeReturned`). Words the person did not type (a suggestion, a share) go with their `draftFrom` mark, so the backend refuses them as a steer (`not_allowed`, worded as such), exactly as it refuses an unmarked-text steer from an impersonated session. The add is a send of the signed-in session (`post-add.ts`, `send-sessions.ts`): a sign-out stops its request, nothing goes out with a token read after it, and what comes back is dropped and the store emptied. Sign-out empties the store. The reply's divider is drawn by `host-steer-text.tsx` from `hostSteers` (saved) and the live turn's `hostSteers`, as plain text under a label. Checked in tests with a fake client and send; not on a device (the tray's button row is drawn from the tests' DOM stand-ins, never from the native views).

## Jumps between own messages

`src/chat/own-messages/`, over the message list of `app/chat/[threadId].tsx`. `useMessageList` owns the list's ref, its geometry, whether its end is on screen, and
the jumps (`message-jump.ts`, without React); `toEnd` is the one way to the end.

- **Whose a message is** — `isOwnPrompt` (`own-text.ts`), from the backend's own readers of the marks on a part (`attached-parts`, `guest-text`, `not-typed-text`, exported to the
  clients). Neither a shown nor a saved row has the parts, so `toRow` decides once and the row keeps the answer: `ownText`, what the person typed, or what the message is when
  they typed nothing (`own_text` in the saved copy; a row saved before the column reads as nobody's until a live read). `shareText` is no stand-in: it holds a document's text
  and the question the server writes for a file sent alone. A prompt a computer saved without saying who typed it counts as the person's: an imported session holds only
  those, and a file-event hook's prompt has the same mark.
- **Where a tap goes** — `placeIn` and `turnTarget` (chat-ui), as the web's rail and keys do: from inside a long answer, up is first the start of its own question. The place a tap
  counts from is where the last one went, while its scroll runs or the message is on screen: near the end the list cannot bring a message to its top.
- **Older messages** — up at the oldest loaded message asks for a fill with an `isDone` of its own, through the same runner as the fill after opening: one fill at a time, at most
  `MAX_FILL_PAGES`, saved once. A refresh that asks for its fill meanwhile keeps that `isDone`. The decision reads `readHistory()`, which can be ahead of the render; the
  scroll waits until the list holds the row.
- **The place** — `maintainVisibleContentPosition` keeps what is read in place while rows come in above it, and `anchorVisibleContent` holds the message a jump
  landed on while heights change. The list lets go at the person's scroll and tells of it (`onUserScroll`: a finger, the status bar, and a screen reader's).
- **Not checked on a device:** the scroll over long unmeasured rows, VoiceOver and TalkBack.
