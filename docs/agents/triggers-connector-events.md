# Connector events: a trigger that wakes on new mail

Reference for `backend/lunora/triggers/AGENTS.md` and `backend/lunora/connectors/AGENTS.md`.

## What it is

An event trigger with `eventSource.kind === "connector"` polls one of the owner's own connected accounts (Gmail only) on the
usual watcher schedule: minimum interval 5 minutes, at most 10 switched-on watchers, a check that costs no model call. Both the
interval and the wait after a firing are at most `EVENT_MAX_CONNECTOR_PERIOD_MINUTES` (60). A check reads the inbox of the last two
days through the connector's hosted MCP server and fires when a message appears whose id the watcher has not handed to a run.

## Which messages a check sees

Two read-only tools, both named in `GMAIL_INBOX_TOOL`: `search_threads` lists the threads of the last two days, with up to five of
each thread's messages; a thread the search gave only some messages of (`messageCount` is more than it returned, or absent) is read
whole with `get_thread`. So every inbound message in the window is seen, however many arrive in one thread between checks and
whatever the owner's own reply last in the thread hides. A message with no `labelIds` fails the check: its absence is not proof that
the message is inbound. An inbox message with no usable time (`internalDate`, else `date`) fails it too: a thread read whole can hold
messages of any age, and one that cannot be dated cannot be told from old mail. A message the person wrote (`SENT`, `DRAFT`) never fires. A message older than the window is left out; its
time is `internalDate`, else `date`, read as a number.

A thread matches a search through any ONE of its messages, so a message of a matching thread is not itself a match. Each message
must be in the inbox (`INBOX` label: an archived message of a matching thread is left out) and must match the owner's terms
(`gmail-query.ts`). Only a sender and a subject can be checked from what the tools give of a message, so the terms are limited to
`from:` and `subject:`, joined by a space, `OR` and parentheses, with a quoted value when it has spaces; anything else (a bare word,
which Gmail matches in the body; a label; a date; an exclusion) is refused when the watcher is saved, and fails a check when a stored
watcher has it.

The owner's search terms are parsed the way Gmail reads them, an `OR` binding tighter than the space around it (`from:a subject:b OR subject:c` is
`from:a` AND (`subject:b` OR `subject:c`)), and saved with every group explicit (`(from:a (subject:b OR subject:c))`, the form the
settings page then shows). That one form is what Gmail is asked, `in:inbox newer_than:2d <terms>`, and what each message is checked
against, so an unparenthesised `OR` has one meaning in both and cannot reach past the bound. `from:`
splits the sender into parts the way Gmail does as far as it is known (on whitespace, `<>"',`, `@`, `.` and `-`) and the value must be a run of
those parts, so `from:alice` is not `malice@other.com` and `from:john` is `john-doe@example.com`. A value with an `@` or a `.` is an address or a
domain: it is matched as written against the sender's address alone, written `Name <address>` or bare (a sender written any other way matches no
address or domain filter, because a display name is written by the sender): a full address must be the address (`other-ada@example.com` is not
`ada@example.com`), `@domain` is its domain or a subdomain, and a dotted value is its domain, a subdomain, or a run of the parts before the `@`.
A bare word may also match a word of the display name. A `subject:` value is a run of the subject's words, compared composed (NFC), with the
spacing and punctuation between words ignored. `from:me` cannot be checked (the owner's own alias) and is refused like any
other term that cannot.

What the public tool list guarantees, and so what a check relies on: `search_threads` gives each thread's `messageCount` (documented as
the thread's total number of messages in Gmail) and "a subset of up to 5 related messages", without saying WHICH messages; the
`messages` list is "ordered chronologically", which orders the list, not the choice of subset. `get_thread` retrieves all messages of a
thread. So only a `messageCount` that the given messages reach proves a thread whole; the times of the messages given prove nothing
about the ones left out, and a thread whose count is not the number given (more, fewer, or none) is read whole with `get_thread`, whose
answer must hold exactly its own count, or the check fails. A thread that comes up again on a later page is read again only when the
search shows a message its whole read did not have. Every message needs an arrival time (the internal date, else the date header; a
blank is no time), or the check fails. A check that needs more than
4 pages, more than `EVENT_MAX_MAIL_THREAD_READS` (40, ten for each page) whole-thread reads, holds more than 200 messages, or reads more than 1,000 messages in whole threads together (`GMAIL_INBOX_MAX_READ_MESSAGES`, counted
before they are parsed, whatever their labels) fails. A message id given for two threads is a malformed answer, not mail to overwrite (it
cannot tell what is new from part of an inbox, and leaving messages out would hide them): the owner narrows the search terms, and
the form says the limits.
A message that gives no subject is judged by what its subject could be: left out when no subject could make it match (the sender already rules it
out), kept when it matches whatever the subject was, and a failed check only when the subject decides (an omitted subject is not an empty one that
fails to match). A failed mail check logs only its message, never the error behind it, which can quote the mail it was reading. The cursor is tied to the connection, not to the mailbox behind it: a watcher switched
back on after its connection was reconnected to a *different* Google account treats that mailbox's last two days as new (at most 200
messages, offered five messages to a firing); reconnecting the same account keeps the cursor.

## Why ids, not a date

Gmail's `after:` and `newer_than:` have a day's granularity, and result order is not documented as a cursor. A date cursor would
either miss mail or hand it out twice. The cursor is the set of ids already given to a completed run (`seen`), and the search only
bounds how far back one check looks. The first look records the inbox and fires nothing. Each check keeps in `seen` only the ids the
inbox still shows (own mail included), so the cursor holds what can still be offered and an id that is still shown is never the
one cut; `CONNECTOR_SEEN_CAP` is only a safety bound. Switching a watcher back on keeps `seen` and the hold of a run that may still be
going (that run settles it, or the hold's lifetime and `isEventRunOutstanding` release it), so mail that arrived while it was off, or that a failed run released, is
offered and a run still going cannot have its mail handed to a second one; editing the account or the search term starts a new baseline.

## The cursor moves when the run completes

`recordEventCheck` claims the occurrence (`claimOnce`, 4 minutes) and schedules the run, but a claim lapses before the 5-minute
minimum interval, so a re-polled message would fire again. The firing therefore HOLDS its ids (`eventState.inFlight`):

- while a hold stands the source starts no further firing, so nothing is handed out twice;
- `updateExecution` settling the run of that firing as `completed` commits the ids into `seen`; `failed` only drops the hold, so
  the mail is offered again (the run failure streak bounds the retries);
- a run that never starts (the queue gives up, the queued delivery lapses, or the delivery finds the watcher off or paused and ends
  without a run: `executeTrigger` lets go of its firing) drops the hold the same way, so switching a watcher off and on before a queued
  run is delivered does not keep its mail held for the run's grace; a delivery that another delivery holds is still going and releases nothing;
- a hold older than `CONNECTOR_HOLD_TTL_MS` is let go only when its run can no longer settle (`isEventRunOutstanding`): the queue has
  not taken it (`pendingRun`); the queue has taken it and nothing has started it (`eventState.acceptedFiring`, set when the queue
  accepts the send, cleared when the run settles; separate from `pendingRun`, which is the send's own record and so cannot make it
  send again); or an execution of that firing is running, found by `by_triggerId_firing` however many other runs came after it. The
  last two count only within `CONNECTOR_RUN_GRACE_MS` of the firing. The jobs queue delivers or dead-letters within minutes
  (`max_retries: 2`, 5 s delay), so a hold with none of these is an orphan and its mail is offered again;
- the commit, and the release when the queue gives up, set `checkedAt` strictly later and clear `leasedAt`
  (`withChecksInvalidated`): `recordEventCheck` writes a check's whole state, so a check that read the hold or the cursor before
  would otherwise write it back. Dropping it this way is not counted as a check that never reported.

A firing carries at most 5 messages (`CONNECTOR_MAX_PER_FIRING`), the OLDEST waiting ones first (by the time they arrived, as a
number: every message has one), and only as many as fit what a run receives (the descriptions, escaped, must fit
`MAX_INPUT_EXCERPT`); the rest wait unheld for the next firing, so none is committed unseen. The search looks back two days and one check reads up to 200 messages, so handing everything out before the oldest leaves
the window needs a firing at least every 72 minutes: that is why the interval and the cooldown are capped at 60 (a test pins the
arithmetic). A slower pace would let mail age out unseen with no failed check. A folded occurrence holds nothing.

## Fail closed

Only a valid, empty envelope (`{}`) means no mail. A reply with no `threads` that reports omitted content or a result count is not
empty and fails. A tool error, a result that is not parseable or does not match the strict schema, a missing result and a search
past the budgets above are an `EventCheckError`, which counts toward the pause (third in a row).

What heals on its own backs the watcher off and never pauses it: a timeout, a network failure, HTTP 408, 425, 429 and 5xx, a 403 whose text says rate limit or quota (Google's way of saying it), a
JSON-RPC internal error, and a tool error whose text says rate limit, quota, unavailable or the like. What only the owner can cure
counts toward the pause (`refusedByGmail`, reading `statusCode`, `status` and the JSON-RPC `code` down the cause chain): any other
4xx (a missing scope, a missing endpoint), and a JSON-RPC protocol error (method not found, invalid params). A connection that is
gone, expired or refused after one forced refresh is `permanent`: the watcher pauses at once and the owner is told. A token that
could not be renewed only because the token endpoint is down is not a verdict: it backs off. Error text is fixed; nothing from the
mail reaches `lastError` or the notice.

## What the run sees, and where it is kept

Sender, subject and a short excerpt of up to 5 messages, each field cut short and passed through `redactSecrets`, as the excerpt of the
firing: `buildEventPayload` puts it inside `<event-data>` after a line saying it is data, with every `<` escaped. The summary line
carries no mail text. The run has `tools: "none"` (`execute.ts`), `learn: false`, and `botComputer` is refused for anything but a
schedule (`assertBotRoutineOptions`).

The excerpt is kept in two places after a run, and the form says both. Before the run it is also held elsewhere, for a short time: on the watcher
as `eventState.pendingRun.payload` until the queue accepts the run (`settleEventRun` removes it; a check that fires nothing blanks the text of
one whose settlement was lost, once it is past `EVENT_PENDING_RUN_HORIZON_MS`, and keeps its firing; until that check the copy stays, even when the run was delivered; switching the watcher off, or a pause after repeated failed checks or runs, blanks it too, since no check runs then, `eventStateSwitchedOff`), and as the arguments of the scheduled job and
of the jobs queue. A job the platform gives up on after its retries is parked with its arguments, and that copy is outside the 28-day sweep.
The two after a run:

- the run log, `triggerExecutions.prompt`, cleared 28 days after the run settled (`pruneExpiredRunPrompts`). `createExecution` does
  NOT copy it to `triggerExecutions.payload` for a firing that holds mail, where nothing would clear it. The firing says so itself
  (`sensitive` on its `pendingRun`, carried through `startEventRun` and the queued `executeTrigger` to `createExecution`), so an edit of
  what the watcher watches between queuing and running changes nothing; a watcher that watches mail now is treated the same when a
  firing carries no mark, so the default keeps nothing;
- the run's own chat: a headless run saves its prompt as the first message of the chat it creates, and that chat is the person's until
  they delete it. It is not pruned, because the person may be reading it.

The cursor holds ids only and is erased with the trigger.

## Unverified

The tool names, arguments and response shapes are read from the public `tools/list` of `gmailmcp.googleapis.com` (2026-12-06). No
authenticated call was made: the call envelope (structured content or JSON text), the result order, the timezone `newer_than` reads in,
that `search_threads` gives `messageCount` and `labelIds` as documented and whether the connector's `gmail.readonly` scope suffices
are not confirmed. Verify before relying on it; a drift fails the check, and a refusal pauses the watcher.

## Another mail source

A new source (IMAP) is one more `kind`, one more port on `EventCheckContext` returning `InboxItem[]`, and one more member of
`vEventSource`; the cursor, the hold and the settle hooks are the connector source's and need no change.
