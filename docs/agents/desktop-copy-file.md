# Desktop "Copy file"

`apps/desktop/src/copy-file.ts`, offered by the web app where the shell has the `copy-file` capability. The rule is in
`apps/desktop/AGENTS.md`; this is why it is built that way.

## One clipboard format for three systems

Electron 45 has no `clipboard.writeBuffer`, so a platform format cannot be written by hand the older way. Its
`clipboard.write` turns a `ClipboardItem` with `text/uri-list` into the system's own "copied files" format: a file URL on
macOS, `CF_HDROP` on Windows, the URI list on Linux. Linux file managers descended from GNOME's read
`x-special/gnome-copied-files` instead, so it is written too, as a raw
`electron application/osclipboard;format="…"` entry.

## Why the file stays on disk

The clipboard names a path, it does not hold the bytes. The newest copy therefore stays in `<userData>/copied-files`
until the next copy or the quit, and the folder is emptied at start to catch what a crash left. Only the process that
holds the single-instance lock may touch it: `ready` also fires in a second launch that is about to quit.

A pasted file is no longer inside the app, so it is marked as downloaded (`Zone.Identifier` on Windows, the quarantine
attribute on macOS) and the system's checks on a program from the internet still apply.
