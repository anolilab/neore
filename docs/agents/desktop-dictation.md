# Desktop dictation (`apps/desktop/src/dictation/`)

The rules are summarized in `apps/desktop/AGENTS.md`; this is the detail and the reasoning.

**Desktop dictation** (`apps/desktop/src/dictation/`, S2 of the dictation plan) is off until the settings
  switch turns it on (`DEFAULT_SETTINGS.enabled: false`); off, no shortcut is registered.
  Hold `CommandOrControl+Shift+D` (`Y` on Windows arm64, `hold.ts`): a `dictation` window opens in its OWN in-memory session (`webRequest` cancels
  everything but its own files, so it has no network), captures 16 kHz mono in the page and sends chunks to the main
  process, which keeps them in memory and writes a WAV to the stdin of a pinned `whisper-cli` (whisper.cpp v1.9.5,
  `scripts/build-dictation-helper.mjs`; static, Metal embedded on Apple Silicon; not offered on Intel Macs, `catalog.ts#SUPPORTED`). Audio never touches disk.
  Non-obvious: `-f -` prints NOTHING without `-otxt` (upstream turns the output name into stdout and drops the segment
  callback), and the default language is `en`, so pass `-l auto`. **`globalShortcut` reports presses only**, so the
  release is the key-up the focused dictation window sees (`before-input-event`), with blur, a second press (ignored while
  the OS is repeating a held key), Escape and a 60 s cap as the other ends. The microphone policy is ONE function
  (`dictation/permissions.ts`) installed on the default session and on the window's: Chromium asks the check handler
  first WITHOUT a `mediaType`, so a check names no kind and only the request (`mediaTypes` exactly `["audio"]`) is the
  audio gate. The model (574 MB on Apple Silicon, else 488 MB) downloads in the main process after a confirm dialog,
  hashed while streaming, renamed into place only on a match. **`getUserMedia` with `--use-fake-device-for-media-stream`
  hangs in a sandboxed shell and on a Mac without a usable audio service**, so the e2e feeds audio through the page's own
  preload bridge; `NEORE_E2E_MICROPHONE=1` uses the (fake) microphone, and `NEORE_WHISPER_CLI` / `_MODEL` / `_CLIP` run a real recogniser.

**Your words** (`words.ts#normalizeWords`, the `words` field): a short list of names and terms (product names, people, functions) the
  recogniser is primed with so it spells them right. They are whisper.cpp's initial prompt, `--prompt "a, b, c"`. Without
  `--carry-initial-prompt` only the first 30 s window is primed (a dictation ends at 60 s, and later windows see the earlier text, spelled as the
  first window spelled it); carrying it into every window would repeat the prompt where whisper is most likely to say it back. Rules:
  - **Local only.** They live in `settings.json` (0600, in the 0700 dictation folder) and nowhere else: not on the backend, in a log,
    analytics or a crash report. The site page cannot read or change them, as it cannot read any dictation setting: the settings channels
    answer the local settings window's own top frame alone (`isOwnFrame`), and the site's preload has no dictation call. Only that window edits
    them (`words` is the fourth field of `parseUpdate`), and `SettingsView.words` goes back to that window alone.
  - **Bounded, and the stored list is the used list.** At most 50 words of at most 40 characters, and at most 400 characters as the prompt (`, `
    between words); all counted in code points, not UTF-16 units; commas and line breaks separate words, control characters become spaces, repeats and overlong words are dropped, and a
    value that is not a list of strings is an empty list (its own fallback in `parseSettings`: it never changes `enabled` or another field). The
    window says when the limits cut something. whisper.cpp keeps only the last `n_text_ctx / 2` (224) tokens of an over-long prompt, so a word list
    in a script that needs many tokens per letter is cut by the engine, not refused.
  - **Not on the command line.** Other accounts on the computer can read a process's arguments, so the words must not be in them. The pinned
    helper reads a LONE `@file` argument as its argument list, one argument per line (`examples/cli/cli.cpp`, "response file"), so with words the
    recogniser writes every helper argument, `--prompt` included, to `prompt-<32 hex>.args` in its `cwd` (the private dictation folder; `wx`,
    mode 0600) and starts the helper with that one argument. The name is relative to `cwd` on purpose: the helper opens it with a narrow-character
    path, which a profile folder with non-ASCII letters would break on Windows. The file is removed when the helper ends (exit, kill, failed start)
    after the ended listeners have run, with retries and never throwing (a scanner can hold it for a moment on Windows; a failure there must not
    stop the transcript), and `sweepLeftoverFiles` removes leftovers at start-up, before the shortcut can start a dictation: argument files (the app was killed while a helper ran) and an unfinished settings write, `settings.json.<uuid>.tmp`, which holds the words. A quit removes the file at once (`kill({ removeNow: true })`), without the retries: on Windows that works only where the system lets go of the file (the helper or a scanner may still hold it); otherwise the next start's sweep removes it. An empty list passes nothing and writes nothing.
    The file's lines are one argument each, so a line break in the model path is refused.
  - **The helper's stderr is not kept while words are in use.** On a bad argument the helper's usage text prints the prompt back, and
    `RecognizerError.detail` goes to the log, so `detail` is the exit code or signal alone.
  - **The model path is passed relative to `cwd`**, with or without words, when the model lies inside it (it does: `models/` under the dictation
    folder), else as it is (the test engine). The pinned CLI checks that the model exists (`is_file_exist`, `common.cpp`) in the Windows code
    page BEFORE `whisper.cpp` reads the path as UTF-8, so an absolute path under a profile folder with non-ASCII letters (`C:\Users\Zoë\…`) would
    be "model file not found" (exit 3; with words, stderr is dropped too). The model's file names are ASCII, so the relative path opens on every
    code page.
  - **The prompt is not speech, but only a silent clip is judged so.** Whisper can say its initial prompt back on silence. When the clip's level
    is below a hundredth of full scale (`recognizer.ts#isNearSilent`, RMS of the PCM), `startRecognizer` drops a segment that is only the
    person's words (compared by letters and digits, case ignored). On a clip with speech such a segment is what was said ("Kubernetes." with
    the word "Kubernetes" in the list) and stays. A partial echo (some of the words, or the words in another order) is not recognised and can
    still get through. The `real-helper` test runs a silent clip with words and expects none of them in the text.
  - **Saving.** The window saves the box 600 ms after the last key and when it loses focus, and shows the stored list then (a word a limit cut
    disappears from the box). A closing window is held for up to a second while its page saves what is unsaved (`SETTINGS_EVENT.flush`, answered
    with `SETTINGS_CHANNEL.flushed`; each request is numbered and an answer to an older one is ignored; `close-hold.ts`); a quit never waits, since a refused close would cancel it, but a quit that another
    `before-quit` listener holds (the quit guard, answered "Keep running") is not a quit (`createQuitWatch` reads `defaultPrevented`), so the hold
    stays on for the rest of the run; a quit nobody held but that was called off later (a page's `beforeunload`) is forgotten when a window is
    opened (`reset`). Opening the window again while a close waits cancels that close. The dictation e2e types and closes
    at once and checks `settings.json`, and leaves the box after a cut to check it shows the stored list.
  - A helper that cannot be started (the argument file cannot be written) ends the dictation with the engine's message like any other start
    failure (`controller.ts#watchStart`).
  - The `real-helper` test runs one clip with words on every OS CI covers, which is what shows the shipped binary accepts the argument file.
    CI ran it on Linux and Windows (the dictation jobs); no macOS helper run and no real microphone run was made on macOS or Windows;
    `fake-whisper-cli.mjs` reads a lone `@file` the way the pinned source does.
