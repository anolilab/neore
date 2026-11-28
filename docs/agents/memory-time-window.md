# MEMORY TIME WINDOW — AGENT NOTES — REFERENCE

The rule is summarized in `backend/lunora/memory/AGENTS.md`, which agents load automatically; this file holds the detail
of the parser. Paths are relative to `backend/lunora/`. The parser is `memory/time-window.ts`; `time-window.test.ts`
pins every phrasing below with today at 2026-11-27.

## What a question names

- Each time phrase is its own span (`TimeWindow.spans`): "3 December or 5 December" is two days, not three.
- ISO dates win over words, and every ISO date is a span. `between X and Y`, `from X until/to Y` and `vom/von X bis Y`
  over two ISO dates are one span from X to Y. An ISO date is digits only with a month 1–12 (`2026-QA`, `2026-13` and
  `2026-12-QA` are none, so the words around them are read); a pasted timestamp (`2026-12-03T10:00`) is its day.
- `from X until/to Y`, `vom X bis Y` and `von X bis Y` over words are one span too, each end read with the question's
  tense. A bare day at one end takes the other end's month and year (`vom 3. bis 10. Dezember`, `from March 3 to 10`);
  an end without a year takes the start's year when the start names one, or the next year when it would fall before
  the start (`from December 20 to January 5`).

## Range words

- `before`/`vor` X: up to the day before X starts, open at the start (`OPEN_START`). `after`/`nach` X: from the day
  after X ends, open at the end (`OPEN_END`). `since`/`seit` X: X's start to today. `until`/`bis` X: today to X's end.
- X is a month, a day (past an article: `before the 3rd of June`, `bis zum 3. Dezember`), a bare year or an ISO date.
  The month is read with the question's tense, except that `since` reads back to the last such month, `until` ahead to
  the next, and a past cue never moves `before` a month to last year. A time on the other side of today ("since 2027",
  "until May 2023") is open there instead, so a span never ends before it starts.
- Around a group of months a range covers all of them: `since May and June` is since May, `until May and June` until
  June.
- An open side compares as text before or after every day, so `windowDays` is far past `DATE_RELEVANCE_MAX_DAYS`: no
  date-only grant, only the boost. Holds and ended signals work as for any span.

## Parts of a month

- `first/last week of|in <month>`, `erste/letzte Woche im <Monat>`: its first or last seven days. `Anfang`, `Mitte`,
  `Ende`: days 1–10, 11–20, 21 to the month's end. The year is the whole month's, then narrowed.
- The `last`/`letzten` of a part is no past cue: "what do I have the last week of December" is the upcoming one.

## Groups and separators

- A group of months may carry days (`May and June 3, 2024`, `the 3rd of June`, `am 3. Juni`), and the group's year
  reaches every member.
- The tokens hold no punctuation, so the text between them is read: `;`, `?`, `!` or a full stop part a group, a range
  word from its time, and a relative year from a month; a comma and `and`/`und` join. A full stop right after a day
  number is its ordinal (`am 3. Juni`).

## Bounds and the gate

- `readAt` keeps what each token read for the rest of the question, so nested range words cost one read per token. A
  question that still spends `MAX_READS` (2,000) names no time.
- Lexicon lookups take a word's own key only (`entryOf`): `constructor` is no day word.
- `retrieveMemories` (`chat/lib/agent-run.ts`) skips a prompt under three words unless it names a day that exists on
  the user's local day ("tomorrow?", not "31 February"), so an appointment can still be found by its date alone.
