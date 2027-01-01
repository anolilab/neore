# dictation-tinyasr

The program behind a second on-device recogniser for the desktop app's dictation, `neore-tinyasr`: one recording in on stdin, its text out
on stdout. Rust, around [tinyasr](https://github.com/dkaraush/tinyasr). **The app does not ship or use it yet**: this package builds it,
tests it and measures it beside the whisper.cpp helper that the app has (`tools/dictation-bench`).

A crate of its own and not a part of `device-core`: that crate acts on the person's computer after signed calls, this one must be able to do
nothing but turn sound into text, and shares no code with it. A process of its own, so a crash or a damaged model cannot take the app down.

## What it promises

- No network code, and it opens nothing but the model files in the folder on its command line. It writes no file.
- The person's own words come on stdin, never on the command line, which other accounts on the computer can read, and in no file.
- Nothing of the recording or the text goes to stderr: the app logs that. A panic prints its place and not its message.
- At most ten minutes of audio. A broken recording is an answer with an error code, and a limit on the time ends a run that hangs.
- **An error never looks like silence.** Each model file is compared with the SHA-256 it was downloaded by before it is used: with a few wrong
  bits the engine hears no speech or writes wrong words, and says nothing. The pins are compiled in from `upstream.json`.

## Input and output

`neore-tinyasr <models folder>`. On stdin a request, an empty line, and a WAV (16 kHz, mono, 16 bit) up to the end of the input. The caller can
send the request while the person still speaks: with a language in it the model is loaded by the time the recording ends.

```text
neore-dictation 1
language auto
candidate de
candidate en
fallback de
word Kubernetes

RIFF…
```

`language` is one of en, de, es, fr, it, pl, pt, ja, zh, or `auto`. With `auto`, `candidate` names each language that may be chosen: those whose
pack the caller has (`languages` in `upstream.json`). `fallback` (optional) is the candidate to take when the recording does not tell. `word`
(up to 50, of up to 40 characters) is a name or term to spell right.

On stdout one line of JSON, and exit code 0:

```json
{
    "version": 1,
    "type": "result",
    "language": "de",
    "probability": 0.94,
    "text": "…",
    "segments": [{ "start": 0.3, "end": 4.1, "text": "…" }],
    "repaired": 0,
    "missing": []
}
```

`language` is `null` when nobody spoke. `probability` is that of the detection, also when it was too low and `fallback` was taken. `missing`
lists stretches (`start`, `end`) where somebody spoke and no text was found: **the app must say so**.

Or, with exit code 1, `{"version":1,"type":"error","code":"…"}`:

| Code                              | Meaning                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `request-invalid`                 | not a request of this version, or over a limit                                |
| `audio-invalid`, `audio-too-long` | not a whole WAV of that kind; over ten minutes                                |
| `model-missing`                   | a file is not there: the pack of a language or a candidate was not downloaded |
| `model-damaged`                   | a file is not the pinned one: download it again                               |
| `engine-failed`, `timed-out`      | the engine gave up on this recording                                          |

## Speech the engine leaves out

The engine can leave out a whole stretch without a word about it, in two ways:

- its search over several texts ends on "nothing was said" for a sentence
  ([#91](https://github.com/dkaraush/tinyasr/issues/91)); the search for one text finds the words;
- its voice detection misses a voice that starts at once or is quieter than what came before
  ([#107](https://github.com/dkaraush/tinyasr/issues/107)); then no search finds them, so comparing two passes shows nothing.

So the check looks for speech between two words (`cover.rs`): a word begins where its first sound was heard, whatever is missing before it. The
voice detection listens again to each longer pause by itself. Where more than 1.2 s of speech have no word, the stretch is recognised again,
alone and with the sentences beside it, in up to three ways each. A recording with speech and no word at all is recognised again however short
it is: "Stop." is half a second. What stays without a word is in `missing`.

A single word of less than about a quarter of a second can still pass for no speech at all, and then the answer is an empty text like that for
silence. The app should say that it heard nothing.

**The engine's own words are never changed, removed or moved.** Another pass may only add words, and only where their place is certain
(`place.rs`): silence parts them from the words beside the gap, or the pass heard those words too, at the same time. Else nothing is added, and
the gap is in `missing`: an honest gap is better than a sentence nobody said.

Two things about the times of the engine:

- The Japanese model gives several sentences as one word with one time, since its file does not name the writing rules the Chinese one has. They
  are put into the copy in memory (`rules.rs`), and each character has a time of its own.
- The full stop of a sentence can come only after the sentence that was left out behind it. A word counts at most as long as a slow speaker
  takes for it.

| Recordings                                                          | Error, engine alone | With the check | Lost, engine alone | With the check | Of these not said to be `missing` | Repaired | `missing` | Of these nothing lost | Changed or moved | Invented |
| ------------------------------------------------------------------- | ------------------- | -------------- | ------------------ | -------------- | --------------------------------- | -------- | --------- | --------------------- | ---------------- | -------- |
| 270 clips of real speech                                            | 6.95                | 6.95           | 1                  | 1              | 1                                 | 0        | 2         | 2                     | 0                | 0        |
| the same, 1.4 times as fast                                         | 8.38                | 8.37           | 1                  | 1              | 1                                 | 1        | 0         | 0                     | 0                | 0        |
| the same, 1.8 times as fast                                         | 12.35               | 12.35          | 2                  | 2              | 1                                 | 0        | 1         | 0                     | 0                | 0        |
| the same, begun 1.5 s late, often inside a word                     | 13.71               | 12.91          | 29                 | 26             | 26                                | 5        | 1         | 1                     | 0                | 0        |
| the same, at a tenth of their level                                 | 7.12                | 7.12           | 1                  | 1              | 1                                 | 0        | 2         | 2                     | 0                | 0        |
| 1350 recordings of two to five sentences, one of them quiet or fast | 12.10               | 9.96           | 123                | 4              | 0                                 | 119      | 4         | 0                     | 0                | 0        |
| 45 recordings of six clips, 1.4 times as fast                       | 10.82               | 9.42           | 8                  | 4              | 1                                 | 5        | 3         | 0                     | 0                | 0        |
| 90 recordings of one or two words                                   | 21.52               | 18.56          | 6                  | 0              | 0                                 | 6        | 0         | 0                     | 0                | 0        |
| 63 clips with numbers and spelled letters (errors in characters)    | 11.88               | 10.28          | 3                  | 1              | 0                                 | 3        | 1         | 0                     | 0                | 0        |

"Lost" is four words in a row, or eight characters of Japanese or Chinese or of the clips with numbers, that are not in the text; or all
of it, where less was said. In the
recordings begun late those are mostly the words that were cut off. "Changed or moved" and "invented" must be zero: `guard.py`, which makes
this table, fails when they are not, and so does the job "Check for left-out speech" of the benchmark.

## Amounts

**The pack of Spanish, Italian and Portuguese drops a zero of most round thousands in Spanish and Italian** ("6000" as "600", "40.000" as
"4000", [#12](https://github.com/dkaraush/tinyasr/issues/12)), and nothing in the text or the sound shows it. It knows English too, with the
same fault, so English has the pack `en-ru-uk`, which is also better at the rest. The Polish pack does it less often in real speech.

| Real speech | Said | Wrong | Wrong in its narrow search | Wrong in both | Wrong, and the two differ | Right, and the two differ |
| ----------- | ---- | ----- | -------------------------- | ------------- | ------------------------- | ------------------------- |
| en          | 11   | 1     | 1                          | 1             | 0                         | 2                         |
| de          | 17   | 1     | 1                          | 0             | 1                         | 1                         |
| es          | 15   | 11    | 15                         | 11            | 7                         | 4                         |
| fr          | 7    | 0     | 0                          | 0             | 0                         | 2                         |
| it          | 9    | 5     | 7                          | 5             | 4                         | 2                         |
| pl          | 12   | 4     | 3                          | 3             | 2                         | 0                         |
| pt          | 17   | 3     | 3                          | 3             | 2                         | 0                         |
| ja          | 13   | 1     | 1                          | 1             | 0                         | 0                         |
| zh          | 16   | 0     | 0                          | 0             | 0                         | 0                         |

| Synthetic voice | Said | Wrong | Wrong in its narrow search | Wrong in both | Wrong, and the two differ | Right, and the two differ |
| --------------- | ---- | ----- | -------------------------- | ------------- | ------------------------- | ------------------------- |
| en              | 20   | 0     | 0                          | 0             | 0                         | 0                         |
| de              | 20   | 0     | 0                          | 0             | 0                         | 0                         |
| es              | 20   | 10    | 13                         | 10            | 5                         | 3                         |
| fr              | 20   | 0     | 0                          | 0             | 0                         | 0                         |
| it              | 20   | 11    | 13                         | 11            | 7                         | 2                         |
| pl              | 20   | 11    | 10                         | 10            | 6                         | 5                         |
| pt              | 20   | 4     | 4                          | 3             | 3                         | 1                         |
| ja              | 20   | 3     | 3                          | 2             | 1                         | 1                         |
| zh              | 20   | 0     | 1                          | 0             | 0                         | 1                         |

The narrow search is no remedy: in Spanish and Italian it is wrong wherever the wide one is, and that the two differ says little, as they often do over a right amount.

## Other decisions

- **Unsure language.** Below a probability of 0.25 `fallback` is taken. Without one the likelier candidate is:

| Start of the clip | Language wrong | of these below the limit | right, below the limit |
| ----------------- | -------------- | ------------------------ | ---------------------- |
| first 1 s         | 14 of 135      | 11                       | 18                     |
| first 2 s         | 6 of 135       | 3                        | 6                      |
| first 3 s         | 2 of 135       | 2                        | 4                      |
| all               | 1 of 135       | 1                        | 0                      |

- **Quiet recordings** are raised to the usual level first. At a tenth of it the bare engine has 11.2 % errors on the 270 clips, 37 % in
  English, and 7.1 % once they are raised.
- **No speech** gives an empty text without asking the recogniser, which can write a word for silence.
- **Own words** do little in Spanish, Italian and Portuguese ([#83](https://github.com/dkaraush/tinyasr/pull/83)).

## Building

`upstream.json` pins the engine by commit, and each of its files and models by SHA-256. `fetch.mjs` gets them; neither is in the repository.
`AGENTS.md` says which commits must not be pinned.

```sh
node fetch.mjs source                                       # once, before any cargo command
cargo test                                                  # the tests that need no model; the others: tests/helper.rs
node ../../apps/desktop/scripts/build-tinyasr-helper.mjs    # apps/desktop/helper-tinyasr/<os>-<arch>/, with the licence texts
```

The binary needs nothing on the machine: static on Linux, the C runtime linked in on Windows. It starts on any x64 or ARM processor of
64 bits and picks the instructions it uses at run time. `licenses/` ships with it.
