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
the backend stores. A queued prompt (a message sent during a turn) is mirrored to `sessionStorage` like any queued text
(`prompt-queue-store.ts`), so a queued quote is there until it is sent or removed. The chip is kept out of analytics capture
(`ph-no-capture`).
