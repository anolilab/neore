# Connector events: a trigger that wakes on new mail

Reference for `backend/lunora/triggers/AGENTS.md` and `backend/lunora/connectors/AGENTS.md`.

## What it is

An event trigger with `eventSource.kind === "connector"` polls one of the owner's own connected accounts (Gmail only) on the
usual watcher schedule: minimum interval 5 minutes, at most 10 switched-on watchers, a check that costs no model call. Both the interval and the wait after a firing are at most `EVENT_MAX_CONNECTOR_PERIOD_MINUTES` (60). A check
reads the inbox of the last two days through the connector's hosted MCP server and fires when a message appears whose id the
watcher has not handed to a run.

## Why ids, not a date

Gmail's `after:` and `newer_than:` have a day's granularity, and result order is not documented as a cursor. A date cursor would
either miss mail or hand it out twice. The cursor is the set of ids already given to a completed run (`seen`, capped at twice what
one check can read: `CONNECTOR_SEEN_CAP`), and the search only bounds how far back one check looks. The first look records the
inbox and fires nothing.

## The cursor moves when the run completes

`recordEventCheck` claims the occurrence (`claimOnce`, 4 minutes) and schedules the run, but a claim lapses before the 5-minute
minimum interval, so a re-polled message would fire again. The firing therefore HOLDS its ids (`eventState.inFlight`):

- while a hold stands the source starts no further firing, so nothing is handed out twice;
- `updateExecution` settling the run of that firing as `completed` commits the ids into `seen`; `failed` only drops the hold, so
  the mail is offered again (the run failure streak bounds the retries);
- a run that never starts (the queue gives up, the queued delivery lapses) drops the hold the same way;
- a hold no run settled lapses after `CONNECTOR_HOLD_TTL_MS` (longer than any wait of a queued run, a test pins it);
- the commit sets `checkedAt` strictly later and clears `leasedAt`: `recordEventCheck` writes a check's whole state, so a check that
  read the cursor before the commit would otherwise write the old one back. Dropping it this way is not counted as a check that
  never reported.

A firing carries at most 5 messages (`CONNECTOR_MAX_PER_FIRING`), the OLDEST waiting ones first; the rest wait for the next firing, so none is committed unseen. The search looks back two days and one check reads up to 200 messages, so handing everything out before the oldest leaves the window needs a firing at least every 72 minutes: that is why the interval and the cooldown are capped at 60 (a test pins the arithmetic). A slower pace would let mail age out unseen with no failed check.
A folded occurrence holds nothing.

## Fail closed

Only a valid, empty envelope (`{}`) means no mail. A tool error, a result that is not parseable or does not match the strict schema,
a missing result, and a search that outruns `GMAIL_INBOX_TOOL.maxPages` pages are an `EventCheckError`, which counts toward the pause
(third in a row). An outage or timeout is an ordinary error: it backs the watcher off and never pauses it. A connection that is
gone, expired or refused after one forced refresh is `permanent`: the watcher pauses at once and the owner is told. Error text is
fixed; nothing from the mail reaches `lastError` or the notice.

## What the run sees

Sender, subject and a short excerpt of up to 5 messages, each field cut short and passed through `redactSecrets`, as the excerpt of the
firing: `buildEventPayload` puts it inside `<event-data>` after a line saying it is data, with every `<` escaped. The summary line
carries no mail text. The run has `tools: "none"` (`execute.ts`), `learn: false`, and `botComputer` is refused for anything but a
schedule (`assertBotRoutineOptions`). The excerpt is stored on `triggerExecutions.prompt` like any run prompt (28 days); the form says
so. The cursor holds ids only and is erased with the trigger.

## Unverified

The tool name, arguments and response shape are read from the public `tools/list` of `gmailmcp.googleapis.com` (2026-12-06). No
authenticated call was made: the call envelope (structured content or JSON text), the result order, the timezone `newer_than` reads in
and whether the connector's `gmail.readonly` scope suffices are not confirmed. Verify before relying on it; a drift pauses the watcher.

## Another mail source

A new source (IMAP) is one more `kind`, one more port on `EventCheckContext` returning `InboxItem[]`, and one more member of
`vEventSource`; the cursor, the hold and the settle hooks are the connector source's and need no change.
