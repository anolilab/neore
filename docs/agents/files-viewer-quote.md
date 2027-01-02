# Quoting lines of a file from the Files view

Code: `apps/web/src/features/chat/files/` (`file-quote.ts`, `file-quote-bar.tsx`), `apps/web/src/features/chat/host/host-quotes.ts`,
`host-quote-chips.tsx`. The rules are in `apps/web/src/features/chat/AGENTS.md`; this is the reasoning.

## What it does

- Select lines in the open file's text, then "Quote in message" under the text. The composer of that thread gets a chip
  (`src/a.ts:12-18`, link "Show file") and the prompt gets the lines as `>` text behind a line naming the file, the lines and when this
  version of the file was read: `` > `src/a.ts`, lines 12-18, as viewed at 14:32: ``.
- The selection is read from the editor (`onSelectionLines`, `selectedLines`) as whole lines. A read-only text takes a caret so a
  selection can be made from the keyboard; its state stays read-only and `inputmode="none"` keeps a touch screen's keyboard away.

## The cap and the checks

- At most 60 lines and 8 KiB (bytes). A bigger selection is refused whole with a message beside the button, never cut: the person
  would otherwise send half a function believing it was whole. The button uses `aria-disabled` so it stays in the tab order.
- The request goes through the generic restore channel, so the composer checks it again where it enters (`addHostQuote`): the path by
  the rule of the backend's `isFolderRelativePath` (copied with its test table, not imported), the line numbers as positive whole
  numbers in order, the cap, hidden characters removed. Nothing that fails is shown or sent.
- A preview that was cut at its size cap can end inside a line, so a selection that reaches that last line is refused with its own
  message (`incompleteLineOf`); the whole lines above it stay quotable. A cut that fell right after a line break leaves none.
- The bar says "Quoted in composer" only when a composer answers the request (`onQuoted` on the restore payload): not while no
  composer has taken it, and not when the composer refused it (too long to send, a session that has ended).
- A file quote names its thread (`quote.file.threadId`). Only that thread's coding-agent composer takes it; the cloud composer refuses
  it (`isFileQuoteRequest`), because its draft is stored and synced.

## No taint, no not-typed mark

The person selected and saw those lines, so the host session is not marked as having been given outside content. A draft source
(`NOT_TYPED_DRAFTS`) is read only on the cloud send path (`draftFrom`); `/hosts/send` takes `{ requestId, text, threadId }` and the
backend sets a session's `taintedBy` from its own sources, so a mark here would be read by nothing.

## Where the bytes go

Quoting is the one place a file's bytes leave the viewer's component state: they become part of the draft and, once sent, the prompt
the backend stores. They are kept out of analytics capture (`ph-no-capture`) and browser storage wherever the web app shows or keeps
that prompt, by one check on the text (`carriesFileQuote`, `files/file-quote.ts`): the header line `formatFileQuote` writes, at the start
of any line, followed by a quoted line. No stored field marks a prompt, so nothing on the server changes. The check over-matches on
purpose (a typed look-alike is masked too); it never needs the file.

| Where the prompt is shown or kept | What is done |
| --- | --- |
| The composer's chip | `ph-no-capture` (a selection from such a prompt keeps the mark: `quote.fileText`) |
| A quote selected from such a prompt | written under the line `> (from lines of a file quoted earlier):`, so the prompt it makes is known for what it holds (`formatFileTextQuote`) |
| A queued message, its edit box included | `ph-no-capture` on the row; left out of the `sessionStorage` copy (`serializePromptQueue`), so a reload drops it |
| The message row in the thread | `ph-no-capture` on the row (bubble, edit box, translation, select box inside it) and `data-file-quote` |
| Search results in the sidebar, the palette | `ph-no-capture` on the hit; the snippet is built from the full text on the page |
| Pinning (a pin keeps its text on the server) | not offered for such a prompt, nor for a selection in it |

Checked and not a surface: a host chat's title is the agent and folder (`acp/remote.ts`), never cut from a prompt; title jobs run
only at `/chat/start`; a host chat cannot be shared; the saved prompt history is written by cloud chats only. A selection from such a
prompt quoted into a reply goes only to a coding-agent composer (`isFileQuoteRequest`).

## Lines of a diff: masked, and stored

An agent's diff is on the server already, so a message that holds lines of one (a review, or lines asked about) is kept out of analytics capture
only. `isMaskedMessage` asks that wherever a message is shown; `carriesFileQuote` alone still decides what is not stored and not pinned, so a queued
question survives a reload. What a prompt of the app quotes from a Git host (review comments, check names) is masked the same way: its line
`HOST_EVIDENCE_START` is in English in every language, so that the message is known by it. A selection from a masked message is quoted under
`QUOTED_REVIEW_START` for the same reason. Every pin is masked: one of a part of such a message does not say what it is. The diffs themselves, the lists of changed files, the comments and the texts from a host carry `ph-no-capture` too, each
dialog and popup for itself, since those are drawn elsewhere on the page. `lib/analytics/masked-code.render.test.tsx` walks through the places: add a
new one there.

## Known limits

- A queued prompt that quotes a file is not mirrored to `sessionStorage`, so it is gone after a reload. Its `tried` bit (a send whose
  answer was lost) goes with it, and a later ordinary item can then offer "Send now" over a turn the quote started. Keeping the bit
  without the text needs a stored form for it: a restored row that cannot be sent, or a flag on the mirror.
- The text check also decides what is not stored, so an ordinary queued prompt typed in exactly the header's shape is not restored
  after a reload, with its attachments. Storing it would store the file text the check exists to keep out; a stored marker would tell
  the two apart.
