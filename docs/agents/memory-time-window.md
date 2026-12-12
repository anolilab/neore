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
  tense, except asked of the future (below). A bare day at one end takes the other end's month and year (`vom 3. bis 10. Dezember`, `from March 3 to 10`);
  an end without a year takes the start's year when the start names one, or the next year when it would fall before
  the start (`from December 20 to January 5`). Asked of the past, such a range may then move back a year, and asked
  of the future, on a year (below).

## The tense, and past questions read back

- The tense is read from a short, explicit list per language, never a general tense detector. Past: `did`, `was`,
  `were`, `had`, `went`, `ago`, `saw`, and, with no auxiliary in the two words before (`pastForm`), a regular `-ed`
  verb after `I`/`we` or `bought`, `happened`, `lived`, `met`; `war`, `waren`, `warst`, `hatte`, `hatten`, `gestern`,
  and the participles `gemacht`, `gewesen`, `passiert`. `last` and `letzte`/`letzten`/`letzter`/`letztes`/`letztem`
  are a cue only right before a time (`LAST_BEFORE_TIME`: a unit, a season, a weekday, `night`/`Nacht` or a month:
  `last December`, `letzte Woche`): `the last meeting in December` and `die letzte Veranstaltung im Dezember` are the
  final ones, still ahead. `habe` alone is no cue: "was habe ich im Dezember gebucht" asks of a booking ahead. Future
  words are listed beside them (`future`, `futureForm`); a question with both, or neither, has no tense.
- A month or day without a year asked of the past is the latest one that has started (`dateSpanOf`). On top of that,
  a past question reads a time without a year one year back (`pastReading`) when its plain reading:
  - lies wholly after today: a part of a month still ahead ("what did I do the last week of November" asked on
    2026-11-20 is 2025-11-24 to 2025-11-30; "was war Ende November" on 2026-11-15 is 2025-11-21 to 2025-11-30), or
  - is a range from this year into the next: "what did I do from November to February" and "from November 20 until
    January 5" asked on 2026-11-27 are last winter, 2025-11-01 to 2026-02-28 and 2025-11-20 to 2026-01-05. However
    early it starts: "from March to February" is 2025-03-01 to 2026-02-28.
- What keeps this year: a month in progress ("what did I do in November" on 2026-11-27 is this month so far), a part
  already begun ("Anfang November", "Ende November" on 2026-11-25), a range within this year ("from November 20 until
  December 5"), and every future or neutral question ("what's planned from November to February" is 2026-11-01 to
  2027-02-28). Asked in January, last winter starts last year and is read as named.

## Future questions read ahead

- A month or day without a year asked of the future is the next one that has not ended (`dateSpanOf`): "what is
  planned for November 20" asked on 2026-11-27 is 2027-11-20.
- A range with both ends without a year is read with no tense first (`futureReading`), then moved on a year only when
  that reading has ended before today. "what is planned from November 20 until January 5" asked on 2026-11-27 is under
  way, 2026-11-20 to 2027-01-05, as is a range that ends today ("vom 20. bis 27. November"). "from March to May" and
  "from November 1 until November 26" have ended: they are 2027-03-01 to 2027-05-31 and 2027-11-01 to 2027-11-26.
- Asked in January, a range named from November starts in the November ahead: "what is planned from November 20 until
  January 5" on 2027-01-03 is 2027-11-20 to 2028-01-05.
- Range words (`before`, `after`, `since`, `until`) keep their own year rule below.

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
  `Ende`: days 1–10, 11–20, 21 to the month's end. The year is the whole month's, then narrowed; asked of the past, a
  part still ahead then moves back a year (above).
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
