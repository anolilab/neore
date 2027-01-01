# dictation-tinyasr: rules

`README.md` has the format, the measurements and the reasons.

- **Never change, move or remove a word of the engine's own text.** Another pass may only add words, where their place is certain
  (`src/place.rs`); else the stretch goes into `missing`. `guard.py` and the job "Check for left-out speech" fail otherwise.
- **`missing` has to reach the person**, and an error is never an empty text: both would lose what somebody said without a word about it. A
  recording in which somebody speaks gives a text or a `missing`, however short it is.
- **Never pin a commit of the engine before 2026-12-29**: those are under the GPL. The crate `tinyasr` on crates.io is such a version.
- A new pin: every SHA-256 in `upstream.json`, then `guard.py` in full and the tables in the README, since all limits here were measured with
  this engine and these packs.
- Nothing of the recording or the text goes to stderr, a file or the command line. `tests/program.rs` holds the panic path to it.
- The limits of `src/request.rs`, `src/wav.rs` and `src/program.rs` are the app's too: `apps/desktop/src/dictation/helper.limits.test.ts` compares
  them, and `apps/desktop/project.json` names this package so that the test runs when only the Rust side changes.
- Never commit a recording of a system voice (macOS, Windows): their licences do not allow it. `tools/dictation-bench/README.md` has the voices
  that do.
- No cargo command works before `node fetch.mjs source`.
