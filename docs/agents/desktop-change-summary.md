# A TURN'S CHANGE SUMMARY

Reference for `apps/desktop/AGENTS.md`, which keeps the short rule. Read it before changing `acp/changes.ts`.

An agent may report edited passages, not files, so a listed file is diffed from the turn's recorded states when both sides are certain (absent from a state is not absent on disk), else from the reports; a text that is not the file, or a file that cannot be read, keeps each edit apart, its hunks marked `excerpt`. Never print a reported passage's line numbers as the file's. A file is marked `recorded` only when the sent hunks are the states' own, unmasked; the read of the states has one deadline, lock wait included.

**Undoing one block of that diff** (`checkpoints/block.ts`, `checkpoints/index.ts#block`): the call names a block by its fingerprint only, every byte written comes from the two recorded states, and the file must be exactly the turn's `after` with whole recorded blocks undone (`CheckpointRecord.undone`, or none). Never match loosely. It is journaled and written as a one-row restore. What it wrote is kept on the turn's record (`written`), so a restore of the files does not take it for the person's edit; the journal carries the new `undone` list, which a Finish puts on the record.
