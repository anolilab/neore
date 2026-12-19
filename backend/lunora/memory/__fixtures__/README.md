# Retrieval eval fixture

Data for `../retrieval-eval.test.ts`: does long-term memory retrieval inject the right memories? Everything here is
synthetic; there are no real people and nothing comes from a public benchmark.

## Files

- `retrieval-eval-phrases.json` — the hand-written phrase bank: 16 hobby topics, each with six facts (one per aspect),
  six questions that paraphrase them, an event phrase and five per-persona details; plus questions about topics nobody has,
  and ten facts holding an exact token (a part number, a serial, a name, a rare word) with a question naming it and one
  naming a token nobody has; and eight `identifiers` of other formats (`MX-RTA-4471`, `LK 4 7 1 9`, `R2-D2`), each with
  a question naming it, often spelled another way, and one naming a code nobody has that shares its parts.
- `build-retrieval-eval.mjs` — combines the bank with a seeded random generator into personas, memories and queries.
  The script is deterministic: `node backend/lunora/memory/__fixtures__/build-retrieval-eval.mjs`, then
  `npx oxfmt backend/lunora/memory/__fixtures__`, rewrites `retrieval-eval.json` identically. The phrases and the
  labelling rules are written by hand; the 2,842 memory rows and their ages, confidences and tags are generated. The
  ages and the confidence and importance ranges are assumed (older rows are more common; identity rows score higher
  than activity rows), not read from what extraction emits. Every row is created before it is last confirmed, and
  neither is after `today` (the script refuses to write one that is not, and the test checks it).
- `retrieval-eval.json` — the fixture the test reads.
- `retrieval-eval-rerank.json` — the reranker's score for each question and each row retrieval sends it, written by
  `score-reranker.mjs` (the production model, `bge-reranker-base`, as its fp32 ONNX export, run locally; the recipe is at
  the top of the script), each question trimmed and lowercased as injection sends it (`agent-run.ts` keys its retrieval
  cache on that text). Scores are keyed by the text scored, so a question whose text or candidates changed since (a
  row it never scored, or one reworded) is answered as a failed reranker is: in the scored order. Regenerate it after a change to what reaches the reranker.

## What is in it

- 5 personas with 244 to 324 memories each (153 to 205 own active rows, with a project's rows beside them: below), and a sixth
  (`p6`, 244) for the `dated` questions: a copy of the first with 22 rows added, so no row the first 180 questions read changes.
  Each has more than the 100 rows of the candidate window, so which rows reach scoring matters. A seventh (`p7`, 1,182)
  is the dilution persona (below).
- Types: identity, preference, context, activity, experience. Dated rows (`eventStart` in the past and ahead, `validUntil` in the past, today and
  ahead), older versions of a fact (replaced, expired, or still active but confirmed longer ago), pinned rows, rows of two bots (`bot-a` joins some chats, `bot-b` never does), expired rows,
  low-signal filler, and a few rows with no vector (`noVector`).
- 180 queries (36 per persona) and 43 on `p6` (25 `dated`, 7 `abstain` that name a time, 11 `datedPhrases`), each labelled with the memory ids
  a good retrieval returns:

| Category          | Queries | Label                                                              |
| ----------------- | ------- | ------------------------------------------------------------------ |
| `single`          | 50      | one fact                                                           |
| `multi`           | 30      | two facts of one topic, learned at different times                 |
| `temporal`        | 30      | the event that happened in a named month (on or before `today`)    |
| `update`          | 20      | the newest statement; an older version also exists                 |
| `exact`           | 20      | the one fact holding the exact token the question names            |
| `abstain`         | 30      | none: the topic was never mentioned, or the token is nobody's      |
| `dated`           | 25      | every event in the asked time, or the one row of its theme         |
| `abstain` on `p6` | 7       | none: a time and a topic nobody mentioned ("the weather tomorrow") |
| `datedPhrases`    | 11      | as `dated`, in phrasings read later (below)                        |

The `dated` questions (a third pass, seed `dated`) name a time in English or German: tomorrow, today, yesterday,
last / next week, next month, December, 3 December, in 3 days, 5 days ago, May 2023, 2023, an ISO day. Each carries the
`window` it asks about, written in the generator; the expected rows are computed from it, never from the parser, and
the eval checks the parser reads the same window. Their rows are events (ahead and past, of the asked time and of
others), periods (`Lived in Leipzig`, 2021 to 2024), and facts with an end date that holds through the window or ends
before it. A question about a relative time alone ("what is coming up tomorrow") embeds on an aspect only, with no
month dimension, as an embedding does not know which day tomorrow is; one that names a month ("what are my plans for
December") carries that month's dimension (40 for December), as the events of that month do. Seven more name a time beside a topic nobody mentioned ("what is the weather like
tomorrow", "was koche ich heute"), labelled `abstain` and reported as `datedAbstain`, apart from the 30 above.
Eleven more, appended last so every earlier row and question draws the same numbers, are `dated` questions in
phrasings the parser learned later, reported as `datedPhrases` so the 25 keep their numbers: short questions of a time
alone ("tomorrow?", "Termine morgen?"), the days between two ISO dates, part of a month ("the first week of
December", "Anfang" and "Mitte Dezember"), and a range open at its start ("where did I live until March 2021"). The
eval ranks them; that a prompt under three words reaches retrieval at all is tested in `agent-run.load-context.test.ts`.

The `exact` rows are a second pass of the generator with its own seed, so the rows before them are as they were. The
`identifiers` rows are a fourth pass on the first five personas, after the sixth is copied: 8 old rows and 16 questions
(8 naming the code, 8 naming one nobody has), reported as the `identifier` slice and never in `overall`. On it, Recall@8
and NDCG@8 read 0.500 → 1.000 and the abstain rate 0.750 → 1.000 once those formats are identifiers and their other
spellings are searched; every other slice is unchanged. Each is
older than the window, embedded, and copied onto a superseded, an expired or a `bot-b` row that must never be the answer.

**Project-scoped rows** are a sixth pass, with its own seed per persona, appended after every row and question above: the
existing entries are byte for byte as they were (checked by parsing main's fixture and comparing each persona's memories and
the queries as exact prefixes, and `git diff` shows no removed line). A row's scope is the pair (`botId`, `projectId`): the
user's own row has neither, a bot's row has a bot, a project's row a project, and a row with both is refused at write (the
test checks the fixture has none). Each of `p1` to `p6` gets rows of two projects, `project-p1` and `project-p2`:

- a _twin_ of every row a question expects, 15 to 39 per persona: the same words, the row's own tags plus the question's (so its
  cosine to that question beats the answer's), mostly younger than the answer (all but six by creation time; so it mostly leads a keyword page, which orders by
  occurrences, then newest). An event keeps its dates, a fact its end date while in effect, so a twin of a dated event is
  relevant by its date alone for the `dated` questions. The twins of `exact` and `identifier` facts hold the same code.
- eight low-signal notes that brush a topic of the persona.

None is ever the answer, and every question runs with no project in scope, as before. The test asserts no project row is
ever injected or a candidate (with and without a vector search), and runs the same questions with each project row read as
the user's own (`projects: "stripped"`): 252 of the 269 questions of `p1` to `p6` then inject a project row, so the rows
sit close enough to win a slot and the assertion has teeth. They take slots in the 50-row keyword page, and in the 90-hit vector fetch
until a shard's scope keys are done; the simulation filters scope inside the fetch, as production does on a done shard. That moved nothing: every one of the 269 questions injects the same rows in the same order
as before, with and without vectors (measured per question, not by the tolerance), and the no-vector Recall@8 (0.603) and abstain
rate (0.667) are as they were.

**The dilution persona** (`p7`, a seventh pass with its own seed, never in `overall`) holds 182 user-wide rows (the facts of
twelve topics and 110 low-signal notes, more than the 100 of the candidate window) and 20 projects of 50 rows each
(`project-d01` to `project-d20`, 1,000 rows) whose vectors crowd the 90-hit vector fetch. Each project row copies a question's
tags, so its cosine to that question beats the user-wide answer's; its words (`Project d03 board entry 17`) share none with any
question, so only the vector leg is crowded, never a keyword page (the test asserts no keyword page holds a project row). The
crowding per question runs from 130 project rows (more than the whole fetch) to 60, and the two abstain questions are crowded
too. Ten questions: eight `single`, labelled with the user-wide answer, two `abstain`, none naming a time, none in a bot's scope.
It is reported as the `dilution` slice. Retrieval asks the index for the nearest 90 vectors whose `memory_scope` is one of the
chat's keys (`u`, `b:<botId>`, `p:<projectId>`) once the shard's key walk is done, so the simulation (`run`) cuts to the chat's
scopes before the 90-hit cut and none of the 1,000 project rows is fetched. `run(..., scopeFiltered: false)` is the query before
the walk is done (all the user's vectors, scope kept afterwards, `topScopedHits`). The control is the same questions with the 1,000
project rows left out; the table gives it → the unfiltered query, then → the filtered one, which equals the control:

| Query                | Recall@8      | NDCG@8        | Expected in window | Off-topic rate | Abstain rate  | Abstain precision |
| -------------------- | ------------- | ------------- | ------------------ | -------------- | ------------- | ----------------- |
| dilution, unfiltered | 1.000 → 0.500 | 0.766 → 0.345 | 1.000 → 0.625      | 0.846 → 0.778  | 1.000 → 1.000 | 1.000 → 0.500     |
| dilution, filtered   | 1.000 → 1.000 | 0.766 → 0.766 | 1.000 → 1.000      | 0.846 → 0.846  | 1.000 → 1.000 | 1.000 → 1.000     |

Unfiltered, six questions' fetches are all project rows (90 of 90); the others hold 84 and 70 (the answerable) and 86 and 68 (the
abstains). **That crowding cost the user-wide answers, four of eight**, though no project row was ever injected: with the whole
fetch taken the in-scope vector hits are none, so no row has a hit and the retrieval reads as if no vector search ran
(`vectorCutIsFull` is false). An answer inside the newest 100 rows was found by its words alone (`p7-dilution-0` and `-2` injected
one or two rows, not six to eight), an older one was lost (`-1`, `-4` and `-5` never became candidates), and one was a candidate and
not injected (`-3`). The project rows are near copies of the question's vector, 60 to 130 per question, so this is a worst case.
Filtered, every question's fetch holds no project row and the slice is its control. The floors are those numbers; the
unfiltered ones stay in the test as the case of a shard whose walk is not done. Every other slice is unchanged, and so is each
of the 269 questions of `p1` to `p6` (the per-question equality test).

The `p7` questions have no stored reranker scores, so they rank in the scored order (`rerank` falls back as a failed reranker does).
A `MEMORY_EVAL_VECTORS` file from before this pass has no vectors for the project rows or `p7`; embed them too before using it.

## Vectors without a model

No embedding model is called. Each memory and each query carries `tags`: sparse weights over 88 dimensions that the test
expands and normalises, so cosine similarity is meaningful and stable.

- dims 0-15: topic. 16-21: topics nobody has (for `abstain`). 22-27: aspect (who, likes, setup, recent, history, plan).
- dim 28: a shared background weight, so unrelated texts are not at cosine 0, as with a real model.
- dims 29-40: month (events and `temporal` queries). 41-63: two noise dims per row. 64-73: one per `exact` fact. 74-79:
  the `dated` themes (home, appointments, travel, work, social, contracts). 80-87: one per `identifiers` fact.
- An `exact` question embeds on a topic nobody has (16-21), so the vector search misses its fact by construction: the
  category measures the keyword search, not how often a real embedding misses a token.

The test simulates the vector step as production runs it: the top `VECTOR_FETCH_K` (90) of all of the user's vectors (other bots', expired
and superseded rows included), then the superseded and expired ones dropped and the best `VECTOR_TOP_K` (30) of the chat's own scopes kept
(`topScopedHits`). The candidates are the window plus those hits that fall outside it (`withVectorHits`: in scope, in effect). A candidate
without a vector hit falls back to the keyword score, except an embedded row older than `VECTOR_SYNC_WINDOW_MS` when the 30 in-scope hits
filled the cut (`vectorCutIsFull`): it was not among the nearest, so it has no relevance. The fixture ages are in days, so every row is older
than the sync window. `now` and `today` come from `meta`, never the clock.

The keyword search is simulated the same way: one lookup per salient term (`keywordLookupTerms`) over every row of the
user, a token starting with the term, most occurrences first, then newest, cut to `KEYWORD_LOOKUP_LIMIT` (50); then the
production filter (`keywordLookupOf`: whole tokens, usable, in scope, 20 kept) and the best `KEYWORD_TOP_K` (30) by BM25
(`topKeywordHits`), fused with the vector hits by rank (`fuseSearchHits`).

## Metrics

Per query, `injected` is what `rankMemories` returns (at most 8) for the candidates `selectCandidateWindow` (the newest `CANDIDATE_WINDOW_SIZE` (100) rows of each scope) and `withVectorHits` build. The test imports both limits from
`../retrieve-ranking.ts`, the constants `retrieve.ts` uses, so changing one in production changes what the eval measures. Vitest
hides console output of a passing run; print the table with
`cd backend && npx vitest run lunora/memory/retrieval-eval.test.ts --silent=false`.

- **Recall@8**: expected ids injected / expected ids. **NDCG@8**: binary gains over the injected order. Both over the
  150 queries that have a label. `overall` is the first 180 queries; `dated` is reported on its own.
- **Expected in window**: expected ids that are candidates at all (the window and the vector hits) / expected ids. It separates a row
  that never reaches scoring from a row the ranking loses.
- **Off-topic rate**: injected rows not in the label / injected rows, over all 150 queries (so an `abstain` query that
  injects anything counts fully). Over all 180.
- **Abstain rate**: share of never-mentioned (`abstain`) queries that inject nothing = `abstain` queries with no injected
  row / `abstain` queries.
- **Abstain precision**: of the queries that inject nothing, the share labelled `abstain`. Undefined while every query
  injects something.

## Results

`BASELINE` in the test holds the numbers of the current retrieval; the test fails when a metric is 0.02 worse than
its number (the off-topic rate, overall and per category: 0.02 higher; expected in window, overall and per category: 0.02
lower). Each cell is the retrieval before the keyword search (vector hits only, word overlap as the fallback) → the
current one, both over this fixture.

| Slice    | Recall@8      | NDCG@8        | Expected in window | Off-topic rate | Abstain rate  | Abstain precision |
| -------- | ------------- | ------------- | ------------------ | -------------- | ------------- | ----------------- |
| overall  | 0.823 → 0.957 | 0.668 → 0.796 | 0.947 → 1.000      | 0.853 → 0.836  | 0.867 → 0.933 | 0.605 → 1.000     |
| single   | 0.940 → 0.940 | 0.830 → 0.822 | 1.000 → 1.000      | 0.880 → 0.880  |               |                   |
| multi    | 0.883 → 0.883 | 0.726 → 0.725 | 1.000 → 1.000      | 0.771 → 0.771  |               |                   |
| temporal | 1.000 → 1.000 | 0.715 → 0.715 | 1.000 → 1.000      | 0.872 → 0.872  |               |                   |
| update   | 1.000 → 1.000 | 0.776 → 0.776 | 1.000 → 1.000      | 0.873 → 0.873  |               |                   |
| exact    | 0.000 → 1.000 | 0.000 → 0.982 | 0.600 → 1.000      | 1.000 → 0.048  |               |                   |
| abstain  |               |               |                    | 1.000 → 1.000  | 0.867 → 0.933 | 1.000 → 1.000     |

With no vector search the keyword-only run reads Recall@8 0.160 → 0.603 and abstain rate 0.433 → 0.667. A number alone
is no identifier, so "is parcel 52690 mine" is answered with the user's own parcel note (ends in 77314) rather than with
nothing; that one query is the abstain rate's 0.967 → 0.933 (and 0.800 → 0.767 without vectors), and both floors record it. Without vectors three more fall to 0.667: an
identifier the memory lacks now weighs in the share instead of zeroing it, so `QZ-5508`, `WTU-40126` and `HIST-318`
reach the sibling code's row through two or more shared words (part, dishwasher; serial, bike; evening, course, up).
With vectors all three still abstain. Single NDCG@8
falls by 0.008 (two queries reorder) because a word the memory never had no longer dilutes the one it does: a row with
no vector that shares one word of a question whose other words are in no memory scores in full. Its floor stays 0.830,
within the 0.02 tolerance. Exact NDCG@8 is 0.982 because each term's BM25 factor is capped at 1 in the keyword share,
so a short row no longer scores above its share: for "have I read Quillfeather" a recent row holding only `read` now
ranks above the shorter Quillfeather row (both injected). On the
150-query fixture before the `exact` rows, the earlier changes (newest-rows window, relevance gate, weights) took
overall Recall@8 0.600 → 0.950 and NDCG@8 0.431 → 0.771.

**The reranker** (`rerankMemories`): the best `RERANK_CANDIDATES` (16) rows that cleared the floor and the threshold,
reordered by the scored order and the cross-encoder's fused by rank, cut to 8; never for a question naming a time, a
search text over 300 characters, or 8 rows or fewer. The eval prints both; on this fixture, and with real vectors
(`bge-m3`, int8 ONNX, embedded locally and passed as `MEMORY_EVAL_VECTORS`, with the reranker's scores for those
candidates as `MEMORY_EVAL_RERANK`):

| Slice    | Recall@8 (tags) | NDCG@8 (tags) | Recall@8 (bge-m3) | NDCG@8 (bge-m3) |
| -------- | --------------- | ------------- | ----------------- | --------------- |
| overall  | 0.957 → 0.947   | 0.853 → 0.885 | 0.837 → 0.920     | 0.676 → 0.772   |
| single   | 0.940 → 0.920   | 0.822 → 0.853 | 0.760 → 0.880     | 0.563 → 0.669   |
| multi    | 0.883 → 0.867   | 0.725 → 0.764 | 0.650 → 0.800     | 0.470 → 0.630   |
| update   | 1.000 → 1.000   | 0.776 → 0.876 | 0.900 → 1.000     | 0.529 → 0.746   |
| german   | 0.900 → 0.900   | 0.758 → 0.743 | 0.733 → 0.733     | 0.497 → 0.520   |
| temporal | 1.000 → 1.000   | 1.000 → 1.000 | 1.000 → 1.000     | 0.951 → 0.951   |

Every abstain rate is unchanged by construction: the reranker sees only rows that are injected either way. Reranking a
question that names a time took temporal NDCG@8 from 1.000 to 0.765 (it reads no dates, and buried the asked month's
event), so those keep the scored order. With tags, one `single` question loses its row ("what was my last ride like":
a low-signal row of the topic scores higher) and one `multi` question its second fact, and the `german` questions order a little worse (NDCG@8 −0.015, better with real
vectors). The `german` questions (30, a
`single` question asked in German of a fact stored in English) are reported on their own. With real vectors the
relevance floor gates far less than with tags (abstain rate 0.167): the tags decide the floors, real vectors only check
a change's direction.

**The floor with real vectors.** On `bge-m3` the best in-scope cosine of an `abstain` question runs from 0.29 to 0.68
(median 0.51; one naming a code nobody has reaches 0.86, and abstains only by the keyword rules), and that of an
answerable one from 0.47 (`morgen?`) to 0.86: the ranges overlap. Swept through this eval, each rule chosen on a tune
half and checked on a report half (queries alternated by id within each slice; at these sizes one question moves a
slice by 0.04 to 0.2); the table is the whole set, against the abstain rate (0.167) and Recall@8 / NDCG@8 at 0.45:

| Rule                               | Abstain (bge-m3) | Worst slice (bge-m3)     | Tags                                   |
| ---------------------------------- | ---------------- | ------------------------ | -------------------------------------- |
| floor 0.50                         | 0.400            | german Recall@8 −0.067   | `datedAbstain` 0.857 → 1.000           |
| floor 0.55                         | 0.567            | german Recall@8 −0.233   | `datedAbstain` 0.857 → 1.000           |
| best hit − 0.10 (at least 0.45)    | 0.167            | temporal Recall@8 −0.200 | off-topic 0.838 → 0.624, update −0.012 |
| nothing unless the best hit ≥ 0.48 | 0.300            | none                     | `datedAbstain` 0.857 → 1.000           |
| nothing unless the best hit ≥ 0.50 | 0.400            | single Recall@8 −0.040   | `datedAbstain` 0.857 → 1.000           |
| nothing unless the best hit ≥ 0.55 | 0.567            | german Recall@8 −0.200   | `datedAbstain` 0.857 → 1.000           |

Only a best-hit gate up to 0.48 loses no slice, and it sits 0.002 under one question ("what is my skill level", 0.482)
on an int8 stand-in of the production model, so the floor stays 0.45. Injection logs `memory.inject` (`retrieve.ts`:
the best cosine, the rows that cleared the floor, those injected, whether it abstained) to tune it on production's own
cosines.

**The asked time** (`../time-window.ts`), measured with and without it on this fixture (the test prints both):

| Slice        | Recall@8      | NDCG@8        | Off-topic rate | Abstain rate  |
| ------------ | ------------- | ------------- | -------------- | ------------- |
| overall      | 0.957 → 0.957 | 0.796 → 0.853 | 0.836 → 0.836  | 0.933 → 0.933 |
| temporal     | 1.000 → 1.000 | 0.715 → 1.000 | 0.872 → 0.872  |               |
| dated        | 0.687 → 1.000 | 0.589 → 0.956 | 0.817 → 0.699  |               |
| datedAbstain |               |               | 1.000 → 1.000  | 0.857 → 0.857 |
| datedPhrases | 0.727 → 1.000 | 0.588 → 0.993 | 0.821 → 0.750  |               |

Every other category ranks byte for byte as without it: of the 180, only the 30 `temporal` questions and the two that
say `today` name a time, and the two rank as before. A month's event now ranks first for "what did I do about coffee in
May". For a day or a week the events of it are found by their date alone (they share no topic with "what did I do last
week"), but only for a question about the time alone, made of question, agenda and time words (`onlyTime`): with
every event of the window relevant by its date, the `datedAbstain` rate read 0.000. For a year only the order moves, so "where was I living in 2023" puts the Leipzig period second, behind the
newer undated home row.

What moved them:

- **Keywords find what vectors miss.** Each of the first six salient query terms is one lookup of the
  `search_memory_text` FTS5 index (reading 50 rows, keeping 20 whole-token, usable, in-scope ones), so a row older than
  the window that holds the query's code or name becomes a candidate. Relevance is the IDF-weighted share of every salient term
  the memory holds at all, over whole tokens (`time` is not `timer`, which cost two abstain queries with prefix
  matching). An identifier the memory lacks (`QZ-5508` when the user has `KX-2291`) counts in the share's denominator at
  the highest IDF, and a row then needs two of the query's terms (or one of its identifiers) to count by keyword. A row holding the leading term and the rare term (that identifier, or the rarest looked-up word,
  held by at most 2 of the user's rows) counts by keyword even when a full vector cut lacks it. The keyword floor is
  0.15: at 0.2, multi Recall@8 reads 0.867. NDCG@8 of multi moves by 0.001.

- **The window is the newest rows.** It used to be the first 100 rows of the index (type descending, then newest), so an
  `activity` row sorted last and only one of the `temporal` rows reached scoring. Now it is the newest 100 of each scope
  whatever the type, and the vector hits outside it are added: every expected row is a candidate.
- **Relevance gates injection.** A row needs a cosine of 0.45 before its other signals count, so a row confirmed last week, or a
  pinned one, is no longer injected for a search it has nothing to do with: a never-mentioned topic injects nothing in 18 of 20
  queries (0 of 20 before). In this fixture the relevant rows start at cosine 0.86 and the unrelated ones end at 0.40 (the
  background weight of dim 28): the abstain rate is 0.35 with the floor at 0.40, and 0.90 or more from 0.41 to 0.86. A relevant fact
  at cosine 0.40 is therefore under the floor, whatever its age. The score threshold is 0.3, since relevance is the floor now.
- **Common words count only where there is no vector.** A memory that has a vector the search did not return is not relevant by
  its words (a question's common words overlap with any memory), unless it holds the query's rare term; one with no vector, or any
  memory when no vector search ran, is found by its keyword score. The last test of the eval runs that path (numbers above).
  A hit under the cosine floor counts the same as no hit returned: letting its keyword share count read abstain rate
  0.933 → 0.733, `datedAbstain` 0.857 → 0.714 and `identifier` 1.000 → 0.625, with no Recall@8 gained in any slice
  (none has a relevant row under cosine 0.86, so the eval shows only the cost); mostly a question naming a sibling code
  got the other code's row through shared words. With that only for a keyword share of 0.7 or more, abstain still read 0.867.
- **Relevance leads the weights.** Recall@8 / NDCG@8 by semantic weight (the rest shared by confidence, importance and recency):
  0.45 (the old 0.18 / 0.12 / 0.25) 0.919 / 0.600; 0.55 0.938 / 0.660; 0.65 (0.12 / 0.08 / 0.15) 0.950 / 0.771; 0.75 0.954 / 0.879;
  0.85 0.958 / 0.911. The fixture's confidence, importance and ages are assumed, not read from extraction, so 0.65 is the middle.
- **The off-topic rate barely moves, by construction.** A query has one or two labelled rows and injects up to 8; the rest are rows
  of the same topic (another aspect), which a label cannot tell from noise. It falls with the noise rows and `mean injected` (8.00 → 6.78).
- **`search_memory` is not in the table.** It asks for cosine 0.35 (keyword 0.1), has no score threshold and returns up to 10; it is
  covered by `retrieve.test.ts` and `retrieve-ranking.test.ts`.
