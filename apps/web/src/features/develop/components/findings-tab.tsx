"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import { CheckCircleIcon, MinusCircleIcon } from "@phosphor-icons/react";
import type { KeyboardEvent } from "react";
import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";

import { prefillComposer } from "@/features/chat/thread/composer-prefill";

import type { DismissReason, HostMoves, Row } from "../lib/findings";
import { canDismiss, canOpenAgain, canReplyTo, coverageOf, incompleteSources, topCommentOf } from "../lib/findings";
import type { FindingPromptInput } from "../lib/fix-prompts";
import { buildFindingPrompt, findingPromptLabel } from "../lib/fix-prompts";
import { shortSha } from "../lib/format";
import { bareLetter } from "../lib/queue-keys";
import type { PullRequestAddress } from "../lib/use-develop";
import { useFileText } from "../lib/use-file-text";
import type { ThreadOutcome } from "../lib/use-findings";
import { useFindings } from "../lib/use-findings";
import { useGuide } from "../lib/use-guide";
import { useIsSideBySide } from "../lib/use-is-side-by-side";
import { useRequestWords } from "../lib/use-request-noun";
import { useReviewMessages } from "../lib/use-review-messages";
import { useReviewedFiles } from "../lib/use-reviewed-files";
import { useStartWork } from "../lib/use-start-work";
import { createDraftEditStore, DraftEditsContext } from "./draft-edits";
import type { FilesTabStores } from "./files-tab";
import type { CodeSource } from "./finding-code";
import FindingCoverage, { useSourceNames } from "./finding-coverage";
import { useDismissWords } from "./finding-dismiss";
import type { FailureView } from "./finding-item";
import FindingItem, { usePlaceText, Who } from "./finding-item";
import { createNewCommentStore, NewCommentsContext } from "./new-comment-session";

/** Rows drawn before the person asks for more. */
const FIRST_ROWS = 50;

const filesStateOf = (files: { data: unknown; failure: unknown; hasNextPage: boolean; isFetchingNextPage: boolean }): CodeSource["filesState"] => {
    if (files.failure !== undefined) {
        return "failed";
    }

    return files.data === undefined || files.hasNextPage || files.isFetchingNextPage ? "loading" : "loaded";
};

const SHELF_NOTE = "text-muted-foreground text-xs";

/** A dismissal that can be taken back right after it. */
interface UndoLine {
    id: string;
    key: string;
    kind: "finding" | "thread";
    title: string;
}

const ShelfHeader = ({
    children,
    count,
    id,
    note,
    onToggle,
    open,
}: {
    children: string;
    count: string;
    id: string;
    note?: string;
    onToggle?: () => void;
    open?: boolean;
}) => {
    const { t } = useLingui();

    return (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h3 className="text-sm font-semibold" id={id}>
                {children} <span className="text-muted-foreground font-normal">{count}</span>
            </h3>
            {note !== undefined && <span className={SHELF_NOTE}>{note}</span>}
            {onToggle !== undefined && (
                <Button aria-describedby={id} aria-expanded={open} className="ms-auto" onClick={onToggle} size="sm" type="button" variant="ghost">
                    {open === true ? t`Hide` : t`Show`}
                </Button>
            )}
        </div>
    );
};

/**
 * What Neore found in a pull request, and what people and bots left open on it, in three shelves: open (worst first), fixed or settled, and
 * dismissed. The line above says how much of the change Neore read. J and K move between the open ones, F, R and D act on the one moved to.
 */
const FindingsTab = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    headBranch,
    headSha,
    hostLabel,
    onOpenFile,
    onOpenGuide,
    pullUrl,
    refreshing = false,
    requestNoun,
    showDiff,
    stale = false,
    stores,
}: {
    address: PullRequestAddress;
    baseBranch: string;
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    baseSha?: string | undefined;
    capabilities: HostCapabilityReportInput;
    headBranch: string;
    headSha: string;
    hostLabel: string;
    onOpenFile: (path: string) => void;
    /** Takes the reader to the guide tab, where a reading is written again. */
    onOpenGuide: () => void;
    pullUrl: string;
    refreshing?: boolean;
    requestNoun: string;
    showDiff: boolean;
    stale?: boolean;
    stores?: FilesTabStores;
}) => {
    const { i18n, t } = useLingui();
    const { requestNoun: promptNoun } = useRequestWords();
    const headingId = useId();
    const root = useRef<HTMLDivElement>(null);
    const undoButton = useRef<HTMLButtonElement>(null);
    const messages = useReviewMessages(hostLabel);
    const placeText = usePlaceText();
    const dismissWords = useDismissWords();
    const sourceNames = useSourceNames();
    const found = useFindings({ address, capabilities, fallbackTitle: t`Comment` });
    const hasGuide = isHostCapabilityAvailable(capabilities, "pullRequest.guide");
    const guide = useGuide(address, headSha, hasGuide);
    const [own] = useState(() => {
        return { draftEdits: createDraftEditStore(), newComments: createNewCommentStore() };
    });
    const { draftEdits, newComments } = stores ?? own;
    const reviewed = useReviewedFiles({ address, baseBranch, baseSha, capabilities, headSha, newCommentStore: newComments });
    const fileText = useFileText(address);
    const [column, setColumn] = useState<HTMLElement | null>(null);
    const isSideBySide = useIsSideBySide(column) === true;
    const work = useStartWork({ address, baseBranch, baseSha: baseSha ?? "", headBranch, headSha, hostLabel, requestNoun, stale });

    const { open, shelves, sources } = found;
    const moves: HostMoves = {
        replies: isHostCapabilityAvailable(capabilities, "review.replies"),
        resolve: isHostCapabilityAvailable(capabilities, "review.resolveThreads"),
    };
    const canLineComment = isHostCapabilityAvailable(capabilities, "review.lineComments");
    const first = shelves.open[0]?.key;
    const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({});
    const [current, setCurrent] = useState<string | null>(null);
    const [dismissing, setDismissing] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [failures, setFailures] = useState<Readonly<Record<string, FailureView>>>({});
    const [notices, setNotices] = useState<Readonly<Record<string, string>>>({});
    const [undo, setUndo] = useState<{ line: UndoLine; note: string | null; token: number } | null>(null);
    const [shelfOpen, setShelfOpen] = useState<{ dismissed: boolean; settled: boolean }>({ dismissed: false, settled: false });
    const [limit, setLimit] = useState(FIRST_ROWS);
    const [replyWanted, setReplyWanted] = useState<{ key: string; token: number }>({ key: "", token: 0 });
    const [refocus, setRefocus] = useState<string | null>(null);

    const visible = shelves.open.slice(0, limit);
    const isOpen = (key: string): boolean => expanded[key] ?? key === first;
    const currentKey = current !== null && visible.some((row) => row.key === current) ? current : visible[0]?.key;

    const filesByPath = useMemo(() => new Map(reviewed.listed.map((file) => [file.path, file])), [reviewed.listed]);
    const codeSource: CodeSource = {
        address,
        baseBranch,
        baseSha,
        capabilities,
        draftCommitId: reviewed.draftCommitId,
        draftsByKey: reviewed.draftGroups.byFile,
        fileText,
        filesByPath,
        filesState: filesStateOf(reviewed.files),
        headSha,
        hostLabel,
        isSideBySide,
        locked: reviewed.draft.data?.submitting === true,
        onOpenFile,
        pageOf: reviewed.pageOf,
        patchBase: reviewed.patchBase,
        patchBaseSha: reviewed.patchBaseSha,
        patchSha: reviewed.patchSha,
        pullUrl,
        reviewable: reviewed.reviewable && canLineComment,
        reviewCommitId: reviewed.reviewCommitId,
        showDiff,
        stale: stale || refreshing,
    };

    const setFailure = (key: string, failure: FailureView | null) =>
        setFailures((known) => (failure === null ? Object.fromEntries(Object.entries(known).filter(([name]) => name !== key)) : { ...known, [key]: failure }));

    const promptOf = (row: Row): FindingPromptInput => {
        const comments = (row.thread ?? row.discussion)?.comments ?? [];

        return {
            baseBranch,
            comments: comments.map((comment) => {
                return { author: comment.authorLogin, body: comment.body, isBot: comment.isBot === true };
            }),
            headBranch,
            number: address.number,
            place: row.place.path === null ? null : { line: row.place.line, path: row.place.path },
            repository: address.repository,
            severity: row.severity,
            source: row.kind === "finding" ? "neore" : "host",
            text: row.finding?.body ?? "",
            title: row.title,
            url: pullUrl,
        };
    };

    const fix = async (row: Row): Promise<void> => {
        await work.run(async (threadId) => {
            const input = promptOf(row);

            prefillComposer(threadId, buildFindingPrompt(input, i18n, promptNoun), findingPromptLabel(input));
        });
    };

    const threadFailure = (outcome: Extract<ThreadOutcome, { kind: "failed" }>, retry: () => void): FailureView => {
        const detail = messages.write({ reason: outcome.reason, status: outcome.status });

        if (outcome.stage === "resolve") {
            return { retry: { label: t`Close it again`, run: retry }, text: `${t`Your reply was posted, but the thread could not be closed.`} ${detail}` };
        }

        if (outcome.stage === "reply") {
            // An answer that never came says nothing about whether the reply went out.
            return { text: outcome.status === "unconfirmed" ? detail : `${t`Nothing was posted.`} ${detail}` };
        }

        return { text: t`Could not tell whether this worked. Check the thread on ${hostLabel}.` };
    };

    const dismiss = async (row: Row, reason: DismissReason, note: string): Promise<void> => {
        setBusy(row.key);
        setFailure(row.key, null);

        const line: UndoLine = { id: row.id, key: row.key, kind: row.kind === "finding" ? "finding" : "thread", title: row.title };
        const top = topCommentOf(row);
        const retry = async () => {
            await dismiss(row, reason, note);
        };
        let done = false;

        if (row.kind === "finding") {
            const status = await found.dismissFinding(row.id, reason, note);

            done = status === "dismissed";

            if (!done) {
                setFailure(row.key, { text: status === "not_found" ? t`That finding is gone.` : t`Could not save this. Try again.` });
            }
        } else if (top === undefined) {
            setFailure(row.key, { text: t`This thread has no comment to reply to.` });
        } else {
            const outcome = await found.dismissThread({ body: dismissWords.replyFor(reason, note), commentId: top.id, note, reason, threadId: row.id });

            done = outcome.kind === "ok";

            if (outcome.kind === "failed") {
                setFailure(row.key, threadFailure(outcome, retry));
            }
        }

        setBusy(null);

        if (done) {
            setDismissing(null);
            setUndo({ line, note: null, token: (undo?.token ?? 0) + 1 });
        }
    };

    // A reason that was posted while the thread stayed open: closing it again only closes it.
    const close = async (row: Row): Promise<void> => {
        const recorded = found.store?.threads.find((entry) => entry.threadId === row.id);
        const top = topCommentOf(row);

        if (recorded === undefined || top === undefined) {
            return;
        }

        setBusy(row.key);
        setFailure(row.key, null);

        const outcome = await found.dismissThread({
            body: dismissWords.replyFor(recorded.reason, recorded.note),
            commentId: top.id,
            note: recorded.note,
            reason: recorded.reason,
            threadId: row.id,
        });

        setBusy(null);

        if (outcome.kind === "failed") {
            setFailure(
                row.key,
                threadFailure(outcome, async () => {
                    await close(row);
                }),
            );
        }
    };

    const reopen = async (line: UndoLine, from: "shelf" | "undo"): Promise<void> => {
        setFailure(line.key, null);

        if (line.kind === "finding") {
            const status = await found.reopenFinding(line.id);

            if (status !== "open") {
                setFailure(line.key, { text: status === "not_found" ? t`That finding is gone.` : t`Could not save this. Try again.` });

                return;
            }

            setUndo((known) => (known !== null && from === "undo" ? null : known));
            setRefocus(line.key);

            return;
        }

        const outcome = await found.undoThread(line.id);

        if (outcome.kind === "failed") {
            setFailure(line.key, { text: messages.write({ reason: outcome.reason, status: outcome.status }) });

            return;
        }

        setUndo((known) =>
            known !== null && from === "undo" ? { ...known, note: t`The thread is open again. The reply you posted stays on ${hostLabel}.` } : known,
        );
        setRefocus(line.key);
    };

    const addToReview = async (row: Row): Promise<void> => {
        const status = await found.addToReview(row.id, headSha);
        const texts: Record<string, string> = {
            applied: t`Added to your review. Nothing is posted until you submit the review.`,
            head_moved: t`The ${requestNoun} has a newer commit. Read it again in the guide before adding this.`,
            not_found: t`That finding is gone.`,
            not_ready: t`This cannot be added any more.`,
            submitting: t`Your review is being submitted. Try again when it is done.`,
            too_many: t`Your review already holds as many comments as ${hostLabel} takes in one review.`,
        };

        setNotices((known) => {
            return { ...known, [row.key]: texts[status] ?? t`That did not work. Try again.` };
        });
    };

    const expand = (key: string) =>
        setExpanded((known) => {
            return { ...known, [key]: true };
        });

    // Focus goes to Undo after a dismissal, and back to the finding after it.
    const undoToken = undo !== null && undo.note === null ? undo.token : 0;

    useEffect(() => {
        if (undoToken > 0) {
            undoButton.current?.focus();
        }
    }, [undoToken]);

    useEffect(() => {
        const element = refocus === null ? null : document.querySelector<HTMLElement>(`[id="finding-row-${CSS.escape(refocus)}"]`);

        if (element !== null) {
            element.focus();
            setRefocus(null);
        }
    }, [refocus, shelves.open]);

    const handleKey = (native: globalThis.KeyboardEvent): boolean => {
        const letter = bareLetter(native);

        if (letter === null || visible.length === 0 || !["d", "f", "j", "k", "r"].includes(letter)) {
            return false;
        }

        const target = native.target instanceof Element ? native.target : null;
        const within = target?.closest<HTMLElement>("[data-finding-row]")?.dataset.findingRow ?? null;

        const key = within ?? currentKey;

        const at = visible.findIndex((row) => row.key === key);
        const row = visible[Math.max(at, 0)];

        if (row === undefined) {
            return false;
        }

        if (letter === "j" || letter === "k") {
            const next = visible[letter === "j" ? Math.min(at + 1, visible.length - 1) : Math.max(at - 1, 0)] ?? row;

            setCurrent(next.key);
            expand(next.key);
            setRefocus(next.key);

            return true;
        }

        if (letter === "f") {
            fix(row).catch(() => undefined);

            return true;
        }

        if (letter === "r") {
            if (!canReplyTo(row, moves)) {
                return false;
            }

            expand(row.key);
            setCurrent(row.key);
            setReplyWanted((known) => {
                return { key: row.key, token: known.token + 1 };
            });

            return true;
        }

        if (!canDismiss(row, moves)) {
            return false;
        }

        expand(row.key);
        setCurrent(row.key);
        setDismissing(row.key);

        return true;
    };

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (handleKey(event.nativeEvent)) {
            event.preventDefault();
        }
    };

    // Coming from the card, focus is on the panel this tab sits in, which is above this element: its keys are heard here too.
    const hearPanel = useEffectEvent((event: globalThis.KeyboardEvent): void => {
        if (event.target === event.currentTarget && handleKey(event)) {
            event.preventDefault();
        }
    });

    useEffect(() => {
        const panel = root.current?.closest("[data-view]");

        panel?.addEventListener("keydown", hearPanel as EventListener);

        return () => panel?.removeEventListener("keydown", hearPanel as EventListener);
    }, []);

    const coverage = coverageOf(found.reading, headSha);
    const generating = guide.data?.guide.status === "generating";
    const openText = ((): string => {
        switch (open.state) {
            case "at_least": {
                return t`At least ${open.count}`;
            }
            case "known": {
                return String(open.count);
            }
            case "unknown": {
                return t`not known`;
            }
            default: {
                return "";
            }
        }
    })();
    const announce = open.state === "known" || open.state === "at_least" ? t({ message: plural(open.count, { one: "# open", other: "# open" }) }) : "";
    const hidden = shelves.open.slice(limit);
    const hiddenParts = [
        [hidden.filter((row) => row.severity === "must_fix").length, (n: number) => t({ message: plural(n, { one: "# must fix", other: "# must fix" }) })],
        [
            hidden.filter((row) => row.severity === "should_fix").length,
            (n: number) => t({ message: plural(n, { one: "# should fix", other: "# should fix" }) }),
        ],
        [hidden.filter((row) => row.severity === "minor").length, (n: number) => t({ message: plural(n, { one: "# minor", other: "# minor" }) })],
        [hidden.filter((row) => row.severity === null).length, (n: number) => t({ message: plural(n, { one: "# comment", other: "# comments" }) })],
    ] as const;
    const hiddenText = hiddenParts.flatMap(([n, say]) => (n > 0 ? [say(n)] : [])).join(", ");
    const problems = incompleteSources(sources);
    const allRead = open.state === "known" && open.count === 0;
    const { sinceLastPush } = shelves;

    const rowFailure = (key: string): FailureView | null => failures[key] ?? null;

    const shelfRows = (rows: Row[], kind: "dismissed" | "settled") => (
        <ul className="surface-raised divide-border/50 divide-y rounded-xl">
            {rows.map((row) => {
                const { standing } = row;
                let how = "";

                switch (standing.kind) {
                    case "dismissed": {
                        how = [dismissWords.reasons[standing.reason], standing.note].filter((part) => part !== "").join(" · ");

                        break;
                    }
                    case "fixed": {
                        how = standing.sha === null ? t`Read again and no longer there` : t`Read again at ${shortSha(standing.sha)} and no longer there`;

                        break;
                    }
                    case "left": {
                        how = t`Its file is no longer part of this change`;

                        break;
                    }
                    case "resolved": {
                        how = t`Resolved on ${hostLabel}`;

                        break;
                    }
                    default: {
                        break;
                    }
                }

                const line: UndoLine = { id: row.id, key: row.key, kind: row.kind === "finding" ? "finding" : "thread", title: row.title };
                const failure = rowFailure(row.key);

                return (
                    <li className="flex items-start gap-3 px-4 py-3 text-sm" key={row.key}>
                        {kind === "settled" ? (
                            <CheckCircleIcon aria-hidden className="text-success-foreground mt-0.5 size-4 shrink-0" />
                        ) : (
                            <MinusCircleIcon aria-hidden className="text-muted-foreground mt-0.5 size-4 shrink-0" />
                        )}
                        <span className="min-w-0 flex-1">
                            <span className="block break-words">{row.title}</span>
                            <span className="text-muted-foreground block text-xs break-words">
                                {how}
                                {" · "}
                                <span className="font-mono">{placeText(row)}</span>
                                {" · "}
                                <Who row={row} />
                            </span>
                            {failure !== null && (
                                <span className="text-destructive block text-xs" role="alert">
                                    {failure.text}
                                </span>
                            )}
                        </span>
                        {kind === "dismissed" && canOpenAgain(row, moves) && (
                            <Button onClick={async () => await reopen(line, "shelf")} size="sm" type="button" variant="ghost">
                                {t`Open again`}
                            </Button>
                        )}
                    </li>
                );
            })}
        </ul>
    );

    return (
        <DraftEditsContext value={draftEdits}>
            <NewCommentsContext value={newComments}>
                <div className="space-y-4" data-findings-root="" onKeyDown={onKeyDown} ref={root} role="presentation">
                    <p className="sr-only" role="status">
                        {announce}
                    </p>
                    <FindingCoverage coverage={coverage} generating={generating} hostLabel={hostLabel} onOpenGuide={onOpenGuide} requestNoun={requestNoun} />
                    {problems.map((name) => (
                        <p className="text-sm" key={name} role={sources[name] === "failed" ? "alert" : "status"}>
                            {sources[name] === "failed"
                                ? t`Could not read ${sourceNames[name]}. The rest is shown.`
                                : t`Only the first of ${sourceNames[name]} were read, so there may be more.`}
                        </p>
                    ))}
                    <p className="text-sm" role="status">
                        {undo === null ? "" : undo.note}
                    </p>
                    {undo !== null && undo.note === null && (
                        <div className="surface-raised flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl px-4 py-2 text-sm">
                            <span className="min-w-0 flex-1 break-words">
                                {undo.line.kind === "thread" ? t`Dismissed and closed: ${undo.line.title}` : t`Dismissed: ${undo.line.title}`}
                            </span>
                            <Button onClick={async () => await reopen(undo.line, "undo")} ref={undoButton} size="sm" type="button" variant="outline">
                                {t`Undo`}
                            </Button>
                            {undo.line.kind === "thread" && (
                                <span className={SHELF_NOTE}>{t`Undoing opens the thread again. The reply you posted stays on ${hostLabel}.`}</span>
                            )}
                            {failures[undo.line.key] !== undefined && (
                                <span className="text-destructive w-full text-xs" role="alert">
                                    {failures[undo.line.key]?.text}
                                </span>
                            )}
                        </div>
                    )}
                    <section aria-labelledby={`${headingId}-open`} className="space-y-2" ref={setColumn}>
                        <ShelfHeader count={openText} id={`${headingId}-open`}>
                            {t`Open`}
                        </ShelfHeader>
                        {open.state === "loading" && shelves.open.length === 0 && (
                            // repo-rule-disable-next-line live-region-mounted-with-its-message -- a placeholder named by its label, not a message that arrives later
                            <Skeleton aria-label={t`Loading the findings`} className="h-24 w-full rounded-xl" role="status" />
                        )}
                        {shelves.open.length > 0 && (
                            <ul className="surface-raised divide-border/50 divide-y rounded-xl">
                                {visible.map((row) => (
                                    <FindingItem
                                        address={address}
                                        capabilities={capabilities}
                                        code={codeSource}
                                        dismissing={dismissing === row.key}
                                        dismissPending={busy === row.key}
                                        failure={rowFailure(row.key)}
                                        fixPending={work.isPending}
                                        hostLabel={hostLabel}
                                        key={row.key}
                                        moves={moves}
                                        notice={notices[row.key] ?? null}
                                        onAddToReview={
                                            row.finding !== undefined &&
                                            row.standing.kind === "open" &&
                                            !row.finding.inReview &&
                                            canLineComment &&
                                            row.finding.lastReadSha === headSha &&
                                            !stale
                                                ? async () => await addToReview(row)
                                                : undefined
                                        }
                                        onCancelDismiss={() => setDismissing(null)}
                                        onClose={async () => await close(row)}
                                        onDismiss={async (reason, note) => await dismiss(row, reason, note)}
                                        onFix={async () => await fix(row)}
                                        onStartDismiss={() => setDismissing(row.key)}
                                        onToggle={() => {
                                            setCurrent(row.key);
                                            setExpanded((known) => {
                                                return { ...known, [row.key]: !isOpen(row.key) };
                                            });
                                        }}
                                        open={isOpen(row.key)}
                                        replyWanted={replyWanted.key === row.key ? replyWanted.token : 0}
                                        row={row}
                                    />
                                ))}
                            </ul>
                        )}
                        {hidden.length > 0 && (
                            <Button onClick={() => setLimit(limit + FIRST_ROWS)} size="sm" type="button" variant="outline">
                                {t`Show ${hidden.length} more: ${hiddenText}`}
                            </Button>
                        )}
                        {work.error !== null && (
                            <p className="text-destructive text-sm" role="alert">
                                {work.error}
                            </p>
                        )}
                        {allRead && shelves.open.length === 0 && (
                            <div className="text-muted-foreground space-y-1 text-sm">
                                {coverage.kind === "counted" && coverage.read > 0 && (
                                    <>
                                        <p>
                                            {t({
                                                message: plural(coverage.read, {
                                                    one: "Nothing found in the # file that was read.",
                                                    other: "Nothing found in the # files that were read.",
                                                }),
                                            })}
                                        </p>
                                        {coverage.notRead > 0 && (
                                            <p>
                                                {t({
                                                    message: plural(coverage.notRead, {
                                                        one: "That says nothing about the # that was not.",
                                                        other: "That says nothing about the # that were not.",
                                                    }),
                                                })}
                                            </p>
                                        )}
                                    </>
                                )}
                                {coverage.kind === "computer" && <p>{t`Nothing found. Which files your computer's agent read is not known.`}</p>}
                                {coverage.kind === "none" && <p>{t`No comments are open on this ${requestNoun}.`}</p>}
                            </div>
                        )}
                    </section>
                    {(shelves.settled.length > 0 || sinceLastPush > 0) && (
                        <section aria-labelledby={`${headingId}-settled`} className="space-y-2">
                            <ShelfHeader
                                count={String(shelves.settled.length)}
                                id={`${headingId}-settled`}
                                {...(sinceLastPush > 0 && {
                                    note: t({ message: plural(sinceLastPush, { one: "# since the last push", other: "# since the last push" }) }),
                                })}
                                onToggle={() =>
                                    setShelfOpen((known) => {
                                        return { ...known, settled: !known.settled };
                                    })
                                }
                                open={shelfOpen.settled}
                            >
                                {t`Fixed or settled`}
                            </ShelfHeader>
                            {shelfOpen.settled && shelfRows(shelves.settled, "settled")}
                        </section>
                    )}
                    {shelves.dismissed.length > 0 && (
                        <section aria-labelledby={`${headingId}-dismissed`} className="space-y-2">
                            <ShelfHeader
                                count={String(shelves.dismissed.length)}
                                id={`${headingId}-dismissed`}
                                onToggle={() =>
                                    setShelfOpen((known) => {
                                        return { ...known, dismissed: !known.dismissed };
                                    })
                                }
                                open={shelfOpen.dismissed}
                            >
                                {t`Dismissed`}
                            </ShelfHeader>
                            {shelfOpen.dismissed && shelfRows(shelves.dismissed, "dismissed")}
                        </section>
                    )}
                </div>
            </NewCommentsContext>
        </DraftEditsContext>
    );
};

export default FindingsTab;

/** The tab's label: its name, and how many are open when that is known, also said in words. */
export const FindingsLabel = ({ address, capabilities }: { address: PullRequestAddress; capabilities: HostCapabilityReportInput }) => {
    const { t } = useLingui();
    const { open } = useFindings({ address, capabilities, fallbackTitle: t`Comment` });

    if (open.state !== "known" && open.state !== "at_least") {
        return <>{t`Findings`}</>;
    }

    const count = open.state === "at_least" ? `${String(open.count)}+` : String(open.count);
    let words = t({ message: plural(open.count, { one: "# open", other: "# open" }) });

    if (open.state === "at_least") {
        words = t({ message: plural(open.count, { one: "at least # open", other: "at least # open" }) });
    }

    return (
        <>
            {t`Findings`}{" "}
            <span aria-hidden className="text-muted-foreground font-normal">
                {count}
            </span>
            <span className="sr-only">{`, ${words}`}</span>
        </>
    );
};
