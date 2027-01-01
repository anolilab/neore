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
  the OS is repeating a held key), Escape and a 60 s cap as the other ends. Two quick taps lock the recording (below). The microphone policy is ONE function
  (`dictation/permissions.ts`) installed on the default session and on the window's: Chromium asks the check handler
  first WITHOUT a `mediaType`, so a check names no kind and only the request (`mediaTypes` exactly `["audio"]`) is the
  audio gate. The model (574 MB on Apple Silicon, else 488 MB) downloads in the main process after a confirm dialog,
  hashed while streaming, renamed into place only on a match. **`getUserMedia` with `--use-fake-device-for-media-stream`
  hangs in a sandboxed shell and on a Mac without a usable audio service**, so the e2e feeds audio through the page's own
  preload bridge; `NEORE_E2E_MICROPHONE=1` uses the (fake) microphone, and `NEORE_WHISPER_CLI` / `_MODEL` / `_CLIP` run a real recogniser.

**A locked recording** (`controller.ts`): two quick taps record without holding, for up to 10 minutes (`LOCKED_RECORDING_MS`). One more press or
  Finish inserts the text; Escape in the window, Cancel or closing the window drops it.
  - **The first tap keeps recording.** A release within `TAP_MS` of the press does not end the recording: it goes on for `SECOND_TAP_MS`, so nothing
    said from the first tap on is lost. With no second tap it ends as before, and what was heard while waiting is cut off, so a lone tap is still too
    short and silent.
  - **What counts as the second tap.** A press while the keys are known to have been up since the last one. The dictation window sees the key-up only
    once it has the focus, so a very quick first tap can come up unseen. A second press sooner than a held shortcut can fire again is proof by itself
    (`hold.ts#shortestRepeatDelay`): always on macOS, where a hot key fires once; within 200 ms on Windows, whose shortest repeat delay is about
    250 ms; never on Linux, where the delay can be set to anything. Else the proof is a key-up the window saw, or a key of the chord that goes down
    anew in it (`keysWereUp`). Lost focus is no proof. Without proof the press is ignored and the recording stays a held one: on a slow Windows or Linux
    computer, where the window comes late, two very quick taps may have to be made again.
  - **While Start or Search is open on Windows** (or its full-screen set-up page), Windows leaves the keyboard with it, and no `show` or `focus` changes
    that. `BrowserWindow.isFocused` still says true, so never take it for the foreground there. The window then sees no key: letting go does not end a
    hold, which goes on to its 60 s, the next press or a click, and two taps do not lock. From any other app the window has the foreground at once.
  - **All the keys have to come up between the taps** (the settings page and the window say so). With Ctrl and Shift kept down, X11 gives the letter's
    key-up to the grab of the shortcut and not to the window, so nothing shows that it was released; Windows can lose it too.
  - **Repeats** (`hold.ts#createShortcutKeys`): without a release that was seen, a press is a repeat for as long as repeats can follow each other: up to
    `FIRST_REPEAT_MS` after the last press, and once two repeats have shown how fast they come, twice that pause but at least `NEXT_REPEAT_MS`. The
    pause counts only the time in which this process ran, because presses wait while it stands still. So keys held past the end of a dictation start
    no new one, and a real press works again after a short pause. Repeats more than `FIRST_REPEAT_MS` apart (the slowest Filter Keys rates) are not
    covered. The unit answers `repeat`, `again` or `new`; the controller asks nothing else about the keyboard.
  - **Ends that keep what was said**: the 10 minutes (a notice comes one minute before), sleep, a locked screen or another account (`powerMonitor`), the
    switch turned off in settings, and a microphone that goes away (the track ends, the page dies, or no audio comes for `NO_AUDIO_MS`, counted in
    ticks so that a stall of the process is not taken for one). Quitting cancels. Electron has no lock event on Linux, but `getSystemIdleState` answers `locked` there (Chromium asks the desktop's screen
    saver service over D-Bus, else X11's), so it is asked every 5 s while a recording is locked. A locker that tells neither (i3lock, swaylock) is not
    seen: the recording then goes on to its limit.
  - **A speech engine that crashes** does not end a locked recording: the audio is kept, and one new helper gets it at the end (`recognise`). It is the
    same single retry when the helper crashes while it makes the text. The second crash is reported and the words are lost, as when the engine takes too
    long.
  - **In sight.** On macOS the window is a panel, the only kind that is shown over another app's full screen (a normal window needs Neore out of the Dock
    for that). It shows itself again when it is hidden, which brings the app back too. On Windows it is not on the other virtual desktops, and on
    Wayland it cannot stay on top: the tray icon gets a red dot, and its menu Finish and Cancel, while a recording is locked (`onActivity`). A Linux
    desktop without a tray has only the window. The window has its full size from the start, since it cannot be resized later everywhere. The display is
    kept awake (a display that sleeps locks the screen).
  - **While the text is made** the window stays, to say so and to offer Cancel, but only when the page confirmed that its microphone is off; a page that
    did not answer is destroyed.
  - **Native questions** (`ask-native.ts`): on macOS a question without a window runs a modal loop that stops the timers and messages of the main
    process, the 10-minute end and the buttons included, while the microphone stays on. Every question and message of the shell goes through
    `showNative` (or `askOn`), which puts it on the visible main window while a dictation is recorded or turned into text, or ends the recording first.
    The file pickers do not block. The quit question is never put on the dictation window, which can close under it.
  - **Where the text goes** (`insert.ts`): Neore comes to the front only within `FOCUS_WITHIN_MS` of the person's own press, release or click, or of
    the 60 s end of a hold. Else they may be busy in another app, where the next Enter would send the draft: the text is inserted, Neore stays behind
    and a notice says so. A person who types in Neore's main window gets the text on the clipboard, because the page would add it to the open chat's
    composer and then move to a new chat. Typing is a key in that window (`hold.ts#isTyping`; only its time is kept) since the recording ended, or
    since it began when it ended by itself. Never judge by the focus alone: the main window gets it back when the dictation window closes. When another
    session is signed in than at the start (`sign-in.ts#signedInSession`, a hash of the session cookie) the text goes to the clipboard too. The main
    process does not know the organization, so a switch of that alone is not seen.
  - **Deleting a model** ends only a held dictation that uses that very model. While a locked recording or its text needs it, the deletion is refused.
  - **Limits that follow the length**: the audio cap, and the time to wait for the text (`recognizer.ts#timeoutFor`: 2 minutes, and 4 times the audio past
    the first minute). That time is counted in steps, so sleep does not use it up. `isNearSilent` judges stretches of 10 s, because the pauses of
    a long clip would hide a few spoken words.

**Your words** (`words.ts#normalizeWords`, the `words` field): a short list of names and terms (product names, people, functions) the
  recogniser is primed with so it spells them right. They are whisper.cpp's initial prompt, `--prompt "a, b, c"`. Without
  `--carry-initial-prompt` only the first 30 s window is primed (later windows see the earlier text, spelled as the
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
    stays below a hundredth of full scale (`recognizer.ts#isNearSilent`, RMS of each 10 s of the PCM), `startRecognizer` drops a segment that is only the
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

**A second recogniser, not in the app yet** (`packages/dictation-tinyasr`; built by `scripts/build-tinyasr-helper.mjs` into `helper-tinyasr/`,
  measured beside the whisper.cpp helper by `dictation-bench.yml`). Its README has the format it speaks, and what it checks and why.
  - **It speaks its own format**, not the arguments and timestamps of `whisper-cli`: the request goes first on stdin, words included, so it needs no
    argument file, and it can be sent while the person speaks.
  - **The engine's own words are never changed**: a second pass may only add some, where their place is certain.
  - **`missing` in its answer has to reach the person.** It is speech for which no text was found; dropping it brings the silent loss back.
  - **Its limits are the app's** (`src/dictation/helper.limits.test.ts`): it must give up before the app stops waiting, or its answer never arrives.
  - **Which pack knows which language** is in `upstream.json` there, which the model store has to read too. English is not in the Spanish pack's
    place on purpose: that pack drops zeros of amounts.
