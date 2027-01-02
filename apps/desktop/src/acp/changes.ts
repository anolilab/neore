/**
 * What an agent's turn changed (plan §4.9). A file counts only when the agent's OWN tool call says it wrote it,
 * and only once that call completed:
 *
 * - **diff content**: an ACP tool call carrying `{ type: "diff", path, oldText, newText }`. Both sides are in the
 * message. A call that is first seen already complete still counts, since the message is the evidence.
 * - **a named path**: an edit, delete or move call that lists `locations` but carries no diff. The file's earlier
 * text is read when the call (or its permission request) first names it, the later text when the call completes. A
 * call first seen already complete has no earlier text to read, so it is left out rather than guessed.
 *
 * There is no `git status` and no folder-wide comparison, so a file somebody else edited in the folder is never
 * listed, and a write the call does not name is left out rather than guessed. What a call reported is frozen when
 * it completes: a later edit of the file changes nothing of it.
 *
 * **What a file is shown from.** An agent may report the edited passage instead of the file, and then neither the
 * line numbers nor a joined before and after mean anything.
 * - Where the turn's two states were recorded (`checkpoints/`), a listed file is diffed from their bytes, so the
 *   patch is the file's own, also with whatever else changed that file during the turn; it is marked `recorded`.
 *   A change the line matching gives up on (`unified-diff.ts`) would show as a rewrite: such a file is shown from
 *   what was reported, and so are the passages of one whose own diff does not fit, with the recorded counts.
 * - Otherwise, and for a file the states cannot give (not captured, over the caps, not text), from what was
 *   reported. A file that does not hold the last reported text, or cannot be read, shows each reported edit on its
 *   own, its hunks marked as excerpts (`excerptHeading`).
 *
 * Everything in a call is the agent's text. Paths are resolved against the approved folder and refused outside it
 * (`..`, an absolute path elsewhere, a symlink that leaves it), a refused path is never read, and sizes are bounded:
 * at most 200 paths, 1 MiB a side, 16 MiB of text held, and a diff budget for the whole turn (`unified-diff.ts`).
 */
/* eslint-disable no-param-reassign -- `CallState` and `Snapshot` are the recorder's own bookkeeping, changed in place as a call goes on */
import type { RecordedSides } from "./checkpoints/types";
import type { FileIo } from "./folder-files";
import { FolderFiles, MAX_FILE_BYTES, textOf } from "./folder-files";
import type { ChangedFile, TurnSummary } from "./host-events";
import { isSummaryPath, MAX_SUMMARY_FILES } from "./host-events";
import type { DiffLimits, Edit, FileDiff } from "./unified-diff";
import { excerptDiff, newDiffLimits, unifiedDiff } from "./unified-diff";
import { withTimeout } from "./with-timeout";

export type { FileIo } from "./folder-files";

/** Text held for the files of one turn, in UTF-8 bytes: waiting in a call, being read, or kept for the summary. Past it, further files are left out. */
const MAX_TRACKED_BYTES = 16 * 1024 * 1024;

/** The patch kept for a turn, in UTF-8 bytes. See `turnEndEvent` for why it is below the backend's 256 KiB. */
export const MAX_PATCH_BYTES = 96 * 1024;
/** How long the end of a turn waits for the reads it started, and again for the recorded states. */
const SETTLE_MS = 5000;

const WRITE_KINDS = new Set(["delete", "edit", "move"]);
/** A call that ended this way wrote nothing that counts (a decline or a cancel is ours; ACP has neither). */
const ENDED_WITHOUT_WRITING = new Set(["cancelled", "declined", "failed"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** What a file is kept as for the summary. */
interface Tracked {
    /** The reported texts, edits that follow on from each other joined: one, unless the agent reported passages. Never empty. */
    edits: Edit[];
    /** The file did not hold the last reported text, so the texts are passages of it. */
    isExcerpt: boolean;
    /** Every side of `edits`, in UTF-8 bytes. */
    size: number;
}

/** The recorded before and after of the turn for `paths`, or undefined when the turn has none (`Checkpoints.turnFiles`). */
export type RecordedReader = (paths: ReadonlyArray<string>, limits: { maxBytes: number; maxFileBytes: number }) => Promise<Map<string, RecordedSides> | undefined>;

/** The earlier text of a file a call names, read when the call was first seen. */
interface Snapshot {
    /** The call ended without writing before the read finished: nothing is to be held for it. */
    abandoned: boolean;
    read: Promise<string | null | undefined>;
    /** Bytes held for the text once read, counted in `held`. */
    size: number;
}

interface CallState {
    /** The paths this call took a slot for. */
    admitted: Set<string>;
    before: Map<string, Snapshot>;
    /** Terminal: failed, cancelled or declined, or already completed. Later updates change nothing. */
    closed: boolean;
    diffs: Map<string, { edits: Edit[]; size: number }>;
    writes: boolean;
}

const runAfter = async <T>(previous: Promise<unknown>, work: () => Promise<T>): Promise<T> => {
    await previous;

    return await work();
};

/** The promise's end, however it went: a chain that waits on it must not be broken by it. */
const settled = async (promise: Promise<unknown>): Promise<void> => {
    try {
        await promise;
    } catch {
        // The caller of the promise sees the failure.
    }
};

const sizeOf = (text: string | null | undefined): number => text === null || text === undefined ? 0 : Buffer.byteLength(text);

/** What a diff costs to hold, or Infinity when either side is over the file limit. Characters are never more than bytes, so a text with too many of them is too big without measuring it. */
const diffSizeOf = ({ after, before }: Edit): number =>
    (after?.length ?? 0) > MAX_FILE_BYTES || (before?.length ?? 0) > MAX_FILE_BYTES ? Infinity : sizeOf(after) + sizeOf(before);

const editsSizeOf = (edits: ReadonlyArray<Edit>): number => edits.reduce((total, { after, before }) => total + sizeOf(before) + sizeOf(after), 0);

/** From the first reported text to the latest: the whole change when the texts are the file's. */
const endsOf = (edits: ReadonlyArray<Edit>): Edit => {
    return { after: edits.at(-1)?.after ?? null, before: edits[0]?.before ?? null };
};

/** Adds an edit, joined to the one before it when it starts from what that one left. */
const joined = (edits: ReadonlyArray<Edit>, edit: Edit): Edit[] => {
    const last = edits.at(-1);

    return last !== undefined && last.after === edit.before ? [...edits.slice(0, -1), { after: edit.after, before: last.before }] : [...edits, edit];
};

const LAST_NEWLINE = /\n$/u;
const BYTE_ORDER_MARK = /^\u{FEFF}/u;

/** The same text, however its byte order mark, its line endings and its last newline are written. */
const plain = (text: string): string => text.replace(BYTE_ORDER_MARK, "").replaceAll("\r\n", "\n").replace(LAST_NEWLINE, "");

/**
 * Whether the reported text is a passage of the file, by what the file holds just after the call: not the text, or nothing that can be read.
 * Undefined where the file is gone and text was reported for it, which says neither.
 */
const isPassage = (held: string | null | undefined, reported: string | null): boolean | undefined => {
    if (held === null) {
        return reported === null || reported === "" ? false : undefined;
    }

    return held === undefined || reported === null || plain(held) !== plain(reported);
};

/**
 * The recorded sides of a file as texts, when they can stand in for the reported ones. A state without the file says only that it was not
 * captured, so that one counts only where the agent reported the same.
 */
const storedEdit = (stored: RecordedSides | undefined, reported: Edit): Edit | undefined => {
    if (stored === undefined) {
        return undefined;
    }

    const before = stored.before === null ? null : textOf(stored.before);
    const after = stored.after === null ? null : textOf(stored.after);

    if (before === undefined || after === undefined || (before === null && reported.before !== null) || (after === null && reported.after !== null)) {
        return undefined;
    }

    return { after, before };
};

/** A file's patch: of its recorded sides when there are any, else of what was reported. */
const diffOf = (relative: string, state: Tracked, stored: RecordedSides | undefined, limits: DiffLimits): FileDiff & { ends: Edit; recorded?: true } => {
    const reported = endsOf(state.edits);
    const recorded = storedEdit(stored, reported);
    const exact = recorded && unifiedDiff(relative, recorded.before, recorded.after, limits, { isExactOnly: true });

    if (recorded !== undefined && exact !== undefined && exact.coarse !== true) {
        if (exact.overflow !== true) {
            return { ...exact, ends: recorded, recorded: true };
        }

        // The passages are small where the file's own diff is not (a long line): they are shown, and the counts stay the file's.
        const passages = state.isExcerpt ? excerptDiff(relative, state.edits, limits, true) : undefined;

        return passages !== undefined && passages.overflow !== true ? { ...exact, ends: recorded, overflow: false, patch: passages.patch } : { ...exact, ends: recorded };
    }

    const diff = state.isExcerpt ? excerptDiff(relative, state.edits, limits) : unifiedDiff(relative, reported.before, reported.after, limits);

    return { ...diff, ends: reported };
};

interface ToolSeen {
    id: string;
    kind: string;
    status: string;
}

export class TurnChanges {
    private readonly calls = new Map<string, CallState>();

    private readonly files: FolderFiles;

    private readonly tracked = new Map<string, Tracked | "dropped">();

    /** Bytes of the texts kept in `tracked`. */
    private bytes = 0;

    /** Work done in the order the calls completed, so two writes to one file land in order. */
    private chain: Promise<void> = Promise.resolve();

    /** Bytes of texts waiting in calls or being read; they move to `bytes` or are let go. */
    private held = 0;

    /** The snapshot reads, in line: one file is read at a time, so the room left is known before the next. */
    private reading: Promise<void> = Promise.resolve();

    private sealed = false;

    private started = false;

    /** The paths taking one of the {@link MAX_SUMMARY_FILES} slots, with how many calls named each. A dropped file gives its slot back. */
    private readonly uses = new Map<string, number>();

    public constructor(
        folder: string,
        private readonly scrub: (text: string) => string,
        io?: FileIo,
    ) {
        this.files = new FolderFiles(folder, io);
    }

    /** Whether any call has named a file: if not, the turn's end needs no waiting. */
    public get active(): boolean {
        return this.started;
    }

    /** One tool call or update (or the call a permission request is about), as the agent sent it. */
    public note(tool: ToolSeen, update: Record<string, unknown>): void {
        if (this.sealed || tool.id === "") {
            return;
        }

        const call = this.calls.get(tool.id) ?? { admitted: new Set(), before: new Map(), closed: false, diffs: new Map(), writes: false };

        this.calls.set(tool.id, call);

        if (call.closed) {
            return;
        }

        if (ENDED_WITHOUT_WRITING.has(tool.status)) {
            this.abandon(call);

            return;
        }

        if (WRITE_KINDS.has(tool.kind) || WRITE_KINDS.has(typeof update.kind === "string" ? update.kind : "")) {
            call.writes = true;
        }

        this.collectDiffs(call, update);

        // The earlier text is only worth reading before the call ran, and only for a path no diff already covers.
        if (call.writes && (tool.status === "pending" || tool.status === "in_progress")) {
            this.snapshot(call, update);
        }

        if (tool.status === "completed") {
            call.closed = true;
            this.commit(call);
        }
    }

    /**
     * The turn's summary, once what it started has finished; undefined when no file was listed. No update changes it afterwards. `recorded`
     * reads the turn's recorded states; without it, or when it fails, the summary is made of what was reported.
     */
    public async summary(recorded?: RecordedReader): Promise<TurnSummary | undefined> {
        this.sealed = true;

        let timer: ReturnType<typeof setTimeout> | undefined;

        await Promise.race([
            this.chain,
            new Promise((resolve) => {
                timer = setTimeout(resolve, SETTLE_MS);
            }),
        ]);
        clearTimeout(timer);

        return this.build(recorded === undefined ? undefined : await this.stored(recorded));
    }

    private async stored(recorded: RecordedReader): Promise<Map<string, RecordedSides> | undefined> {
        const paths = [...this.tracked].filter(([, state]) => state !== "dropped").map(([relative]) => relative);

        if (paths.length === 0) {
            return undefined;
        }

        try {
            // What is held already counts against the turn's room.
            return await withTimeout(
                recorded(paths, { maxBytes: MAX_TRACKED_BYTES - this.bytes, maxFileBytes: MAX_FILE_BYTES }),
                SETTLE_MS,
                "the recorded files were not read in time",
            );
        } catch {
            return undefined;
        }
    }

    /** A slot for the path, for this call. False when the turn already lists as many paths as it may. */
    private admit(call: CallState, relative: string): boolean {
        if (this.tracked.get(relative) === "dropped") {
            return false;
        }

        if (call.admitted.has(relative)) {
            return true;
        }

        const uses = this.uses.get(relative);

        if (uses === undefined && this.uses.size >= MAX_SUMMARY_FILES) {
            return false;
        }

        this.uses.set(relative, (uses ?? 0) + 1);
        call.admitted.add(relative);

        return true;
    }

    /** Room for `size` more bytes of text; takes it when there is. */
    private reserve(size: number): boolean {
        if (this.bytes + this.held + size > MAX_TRACKED_BYTES) {
            return false;
        }

        this.held += size;

        return true;
    }

    /** A call that wrote nothing: what it held and the slots it took go back. */
    private abandon(call: CallState): void {
        call.closed = true;

        for (const diff of call.diffs.values()) {
            this.held -= diff.size;
        }

        for (const snapshot of call.before.values()) {
            // A read still running holds nothing yet; it will see this and keep nothing.
            snapshot.abandoned = true;
            this.held -= snapshot.size;
            snapshot.size = 0;
        }

        for (const relative of call.admitted) {
            const uses = (this.uses.get(relative) ?? 1) - 1;

            if (uses > 0) {
                this.uses.set(relative, uses);
            } else if (!this.tracked.has(relative)) {
                this.uses.delete(relative);
            }
        }

        call.before.clear();
        call.diffs.clear();
        call.admitted.clear();
    }

    private collectDiffs(call: CallState, update: Record<string, unknown>): void {
        const { content } = update;

        if (!Array.isArray(content)) {
            return;
        }

        // One update may report a file in several passages.
        const files = new Map<string, Edit[]>();

        for (const item of content) {
            if (!isRecord(item) || item.type !== "diff" || typeof item.path !== "string" || typeof item.newText !== "string") {
                continue;
            }

            const relative = this.files.relative(item.path);

            if (relative !== undefined) {
                files.set(relative, [...(files.get(relative) ?? []), { after: item.newText, before: typeof item.oldText === "string" ? item.oldText : null }]);
            }
        }

        for (const [relative, edits] of files) {
            const sizes = edits.map((edit) => diffSizeOf(edit));
            const size = sizes.reduce((total, each) => total + each, 0);

            // The latest update wins: an earlier, smaller diff of this path is not what the call ended with.
            this.held -= call.diffs.get(relative)?.size ?? 0;
            call.diffs.delete(relative);

            if (sizes.every((each) => each <= 2 * MAX_FILE_BYTES) && this.admit(call, relative) && this.reserve(size)) {
                call.diffs.set(relative, { edits, size });
            }
        }
    }

    private snapshot(call: CallState, update: Record<string, unknown>): void {
        const { locations } = update;

        if (!Array.isArray(locations)) {
            return;
        }

        for (const location of locations) {
            const relative = isRecord(location) && typeof location.path === "string" ? this.files.relative(location.path) : undefined;

            if (relative === undefined || call.before.has(relative) || call.diffs.has(relative)) {
                continue;
            }

            if (!this.admit(call, relative)) {
                continue;
            }

            const snapshot: Snapshot = { abandoned: false, read: Promise.resolve(undefined), size: 0 };

            this.started = true;
            snapshot.read = this.readEarlier(snapshot, relative);
            call.before.set(relative, snapshot);
        }
    }

    /** Reads one at a time, and stops reading once the turn holds as much text as it may. */
    private readEarlier(snapshot: Snapshot, relative: string): Promise<string | null | undefined> {
        const read = runAfter(this.reading, async () => {
            if (snapshot.abandoned || this.bytes + this.held >= MAX_TRACKED_BYTES) {
                return undefined;
            }

            const text = await this.files.read(relative);

            // The call ended without writing meanwhile: nothing is to be held for it.
            if (snapshot.abandoned) {
                return undefined;
            }

            snapshot.size = sizeOf(text);
            this.held += snapshot.size;

            return text;
        });

        this.reading = settled(read);

        return read;
    }

    private commit(call: CallState): void {
        for (const [relative, diff] of call.diffs) {
            this.started = true;
            this.enqueue(async () => {
                // The path is inside the folder as written; a link in it may still lead out.
                const confined = await this.files.confines(relative);
                const held = confined ? await this.files.read(relative) : undefined;

                this.held -= diff.size;
                this.record(relative, confined ? diff.edits : undefined, isPassage(held, endsOf(diff.edits).after));
            });
        }

        for (const [relative, snapshot] of call.before) {
            if (call.diffs.has(relative)) {
                // The diff stands in for the snapshot; the bytes the read held go back once it has finished.
                this.enqueue(async () => {
                    await snapshot.read;
                    this.held -= snapshot.size;
                });

                continue;
            }

            this.enqueue(async () => {
                const [earlier, later] = await Promise.all([snapshot.read, this.files.read(relative)]);

                this.held -= snapshot.size;
                this.record(relative, earlier === undefined || later === undefined ? undefined : [{ after: later, before: earlier }], false);
            });
        }

        // The queued work holds what it needs; the call keeps nothing for the rest of the session.
        call.before.clear();
        call.diffs.clear();
    }

    private enqueue(work: () => Promise<void>): void {
        this.chain = runAfter(this.chain, work);
    }

    private drop(relative: string): void {
        const known = this.tracked.get(relative);

        if (known !== undefined && known !== "dropped") {
            this.bytes -= known.size;
        }

        this.tracked.set(relative, "dropped");
        this.uses.delete(relative);
    }

    /**
     * Adds what a call reported of a file; a side that cannot be known drops the file. A passage is never joined to the edit before it:
     * passages of two places can follow on, or cancel out, by chance. Where the turn has no room for every passage, the file
     * keeps its first earlier and its latest later text alone.
     */
    private record(relative: string, reported: ReadonlyArray<Edit> | undefined, passage: boolean | undefined): void {
        const known = this.tracked.get(relative);

        if (known === "dropped") {
            return;
        }

        if (reported === undefined || reported.some(({ after, before }) => before?.includes("\0") === true || after?.includes("\0") === true)) {
            this.drop(relative);

            return;
        }

        let edits = known?.edits ?? [];

        for (const edit of reported) {
            edits = passage === true ? [...edits, edit] : joined(edits, edit);
        }

        const kept = known?.size ?? 0;
        const room = MAX_TRACKED_BYTES - (this.bytes - kept) - this.held;
        const ends = endsOf(edits);

        if (editsSizeOf(edits) > room) {
            edits = [ends];
        }

        const size = editsSizeOf(edits);

        if (Math.max(sizeOf(ends.before), sizeOf(ends.after)) > MAX_FILE_BYTES || size > room) {
            this.drop(relative);

            return;
        }

        this.bytes += size - kept;
        // One edit stands or falls with its read. Several stay passages once any of them was one, or where this read cannot say.
        const isExcerpt = edits.length === 1 ? passage === true : passage !== false || known?.isExcerpt === true;

        this.tracked.set(relative, { edits, isExcerpt, size });
    }

    private build(stored: Map<string, RecordedSides> | undefined): TurnSummary | undefined {
        const files: ChangedFile[] = [];
        const patches: string[] = [];
        const limits = newDiffLimits(MAX_PATCH_BYTES);
        let overflow = false;

        // eslint-disable-next-line unicorn/no-array-sort -- a copy; this package's TypeScript lib predates `toSorted`
        const entries = [...this.tracked].sort(([a], [b]) => a.localeCompare(b));

        for (const [relative, state] of entries) {
            // The path as it is sent, after masking: the backend refuses the whole post for one it does not take.
            const shown = state === "dropped" ? "" : this.scrub(relative);

            if (state === "dropped" || !isSummaryPath(shown)) {
                continue;
            }

            const diff = diffOf(relative, state, stored?.get(relative), limits);
            const { ends } = diff;
            const created = ends.before === null || ends.after === null;

            // A write that left the file as it was is not a change; creating or deleting an empty file is.
            if (diff.added === 0 && diff.removed === 0 && (!created || ends.before === ends.after)) {
                continue;
            }

            const patch = this.scrub(diff.patch);
            // Only hunks that are sent as the states have them: masked ones are not the file's bytes.
            const isRecorded = diff.recorded === true && patch === diff.patch && shown === relative;

            files.push({ added: diff.added, path: shown, ...(isRecorded && { recorded: true as const }), removed: diff.removed });

            if (diff.overflow === true) {
                overflow = true;
            } else {
                patches.push(patch);
            }
        }

        if (files.length === 0) {
            return undefined;
        }

        const patch = patches.join("");

        return { files, patch: overflow || Buffer.byteLength(patch) > MAX_PATCH_BYTES ? { tooLarge: true } : patch };
    }
}
