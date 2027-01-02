"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import { CheckCircleIcon, MinusCircleIcon } from "@phosphor-icons/react";
import { use, useEffect, useId, useRef, useState } from "react";

import { prefillComposer } from "@/features/chat/thread/composer-prefill";

import type { HostMoves, Row } from "../lib/findings";
import { canDismiss, canOpenAgain, canReplyTo, coverageOf, incompleteSources } from "../lib/findings";
import { useFoundFindings } from "../lib/findings-context";
import type { FindingPromptInput } from "../lib/fix-prompts";
import { buildFindingPrompt, findingPromptLabel } from "../lib/fix-prompts";
import { shortSha } from "../lib/format";
import { KeptTexts } from "../lib/kept-text";
import { bareLetter } from "../lib/queue-keys";
import { TOUCH } from "../lib/touch";
import { useCodeSource } from "../lib/use-code-source";
import type { PullRequestAddress } from "../lib/use-develop";
import type { UndoLine } from "../lib/use-finding-moves";
import { undoLineOf, useFindingMoves } from "../lib/use-finding-moves";
import { useSourceNames } from "../lib/use-finding-words";
import { useGuide } from "../lib/use-guide";
import { useRequestWords } from "../lib/use-request-noun";
import { useStartWork } from "../lib/use-start-work";
import { useTabKeys } from "../lib/use-tab-keys";
import { createDraftEditStore, DraftEditsContext } from "./draft-edits";
import type { FilesTabStores } from "./files-tab";
import { codeKeyOf } from "./finding-code";
import FindingCoverage from "./finding-coverage";
import { useDismissWords } from "./finding-dismiss";
import FindingItem, { usePlaceText, Who } from "./finding-item";
import { createNewCommentStore, NewCommentsContext } from "./new-comment-session";

/** Rows drawn before the person asks for more. */
const NO_FORMS: ReadonlySet<string> = new Set();
const FIRST_ROWS = 50;

const SHELF_NOTE = "text-muted-foreground text-xs";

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
                <Button aria-describedby={id} aria-expanded={open} className={`ms-auto ${TOUCH}`} onClick={onToggle} size="sm" type="button" variant="ghost">
                    {open === true ? t`Hide` : t`Show`}
                </Button>
            )}
        </div>
    );
};

/** How each settled or dismissed row says how it got there. */
const ShelfRows = ({
    failures,
    hostLabel,
    kind,
    moves,
    onReopen,
    rows,
}: {
    failures: Readonly<Record<string, { text: string }>>;
    hostLabel: string;
    kind: "dismissed" | "settled";
    moves: HostMoves;
    onReopen: (line: UndoLine) => void;
    rows: Row[];
}) => {
    const { t } = useLingui();
    const placeText = usePlaceText();
    const dismissWords = useDismissWords();

    const howOf = (row: Row): string => {
        const { standing } = row;

        switch (standing.kind) {
            case "dismissed": {
                return [dismissWords.reasons[standing.reason], standing.note].filter((part) => part !== "").join(" · ");
            }
            case "fixed": {
                return standing.sha === null ? t`Read again and no longer there` : t`Read again at ${shortSha(standing.sha)} and no longer there`;
            }
            case "left": {
                return t`Its file is no longer part of this change`;
            }
            case "resolved": {
                return t`Resolved on ${hostLabel}`;
            }
            case "sent": {
                return t`Posted on ${hostLabel} with your review`;
            }
            default: {
                return "";
            }
        }
    };

    return (
        <ul className="surface-raised divide-border/50 divide-y rounded-xl">
            {rows.map((row) => {
                const failure = failures[row.key];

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
                                {howOf(row)}
                                {" · "}
                                <span className="font-mono">{placeText(row)}</span>
                                {" · "}
                                <Who row={row} />
                            </span>
                            {failure !== undefined && (
                                <span className="text-destructive block text-xs" role="alert">
                                    {failure.text}
                                </span>
                            )}
                        </span>
                        {kind === "dismissed" && canOpenAgain(row, moves) && (
                            <Button className={TOUCH} onClick={() => onReopen(undoLineOf(row))} size="sm" type="button" variant="ghost">
                                {t`Open again`}
                            </Button>
                        )}
                    </li>
                );
            })}
        </ul>
    );
};

/**
 * What Neore found in a pull request, and what people and bots left open on it, in three shelves: open (worst first), fixed or settled, and
 * dismissed. The line above says how much of the change Neore read. J and K move between the open ones; F, R and D act on the one the focus
 * is in, or, with the focus on the panel, on the one marked as current.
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
    const undoDescriptionId = useId();
    const undoButton = useRef<HTMLButtonElement>(null);
    const sourceNames = useSourceNames();
    const found = useFoundFindings();
    const kept = use(KeptTexts);
    const hasGuide = isHostCapabilityAvailable(capabilities, "pullRequest.guide");
    const guide = useGuide(address, headSha, hasGuide);
    const [own] = useState(() => {
        return { draftEdits: createDraftEditStore(), newComments: createNewCommentStore() };
    });
    const { draftEdits, newComments } = stores ?? own;
    const { setColumn, source } = useCodeSource({
        address,
        baseBranch,
        baseSha,
        capabilities,
        headSha,
        hostLabel,
        newCommentStore: newComments,
        onOpenFile,
        pullUrl,
        refreshing,
        showDiff,
        stale,
    });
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
    const [dismissing, setDismissing] = useState<ReadonlySet<string>>(NO_FORMS);
    const [shelfOpen, setShelfOpen] = useState<{ dismissed: boolean; settled: boolean }>({ dismissed: false, settled: false });
    const [limit, setLimit] = useState(FIRST_ROWS);
    const [replyWanted, setReplyWanted] = useState<{ key: string; token: number }>({ key: "", token: 0 });
    const [refocus, setRefocus] = useState<string | null>(null);
    const openForm = (key: string) => setDismissing((known) => new Set([...known, key]));
    const closeForm = (key: string) => setDismissing((known) => new Set([...known].filter((name) => name !== key)));
    const doing = useFindingMoves({
        found,
        headSha,
        hostLabel,
        onFormDone: closeForm,
        onReopened: setRefocus,
        requestNoun,
    });
    const { undo, undoToken } = doing;

    const visible = shelves.open.slice(0, limit);
    const isOpenIn = (known: Readonly<Record<string, boolean>>, key: string): boolean => known[key] ?? key === first;
    const isOpen = (key: string): boolean => isOpenIn(expanded, key);
    const currentKey = current !== null && visible.some((row) => row.key === current) ? current : visible[0]?.key;

    // Two open rows that hold the same hunk draw what hangs off its lines once: the first of them draws it.
    const cardOwners = new Map<string, string>();

    for (const row of visible) {
        const key = isOpen(row.key) ? codeKeyOf(row, source) : null;

        if (key !== null && !cardOwners.has(key)) {
            cardOwners.set(key, row.key);
        }
    }

    const drawsCards = (row: Row): boolean => {
        const key = codeKeyOf(row, source);

        return key === null || cardOwners.get(key) === row.key;
    };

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

    // A row that holds text being typed stays open when another is opened: nothing the person wrote is taken away.
    const holdsText = (row: Row): boolean =>
        dismissing.has(row.key) ||
        (kept?.get(`reply:${row.id}`)?.text.trim() ?? "") !== "" ||
        (row.place.path !== null && (newComments.get(row.place.path)?.text.trim() ?? "") !== "");

    const openOnly = (key: string) =>
        setExpanded((known) => {
            const next: Record<string, boolean> = {};

            for (const row of shelves.open) {
                next[row.key] = row.key === key || (isOpenIn(known, row.key) && holdsText(row));
            }

            return next;
        });

    // Focus goes to Undo after a dismissal, and back to the finding after it.
    useEffect(() => {
        // Not away from the form of another one that is being filled in.
        if (undoToken > 0 && document.activeElement?.closest("[data-dismiss-form], textarea") == null) {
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

    const handleKey = (native: KeyboardEvent, onPanel: boolean): boolean => {
        const letter = bareLetter(native);

        if (letter === null || visible.length === 0 || !["d", "f", "j", "k", "r"].includes(letter)) {
            return false;
        }

        const target = native.target instanceof Element ? native.target : null;
        const within = target?.closest<HTMLElement>("[data-finding-row]")?.dataset.findingRow ?? null;
        const moving = letter === "j" || letter === "k";

        // F, R and D act on a row: the one the focus is in, or the marked one when the focus is on the panel. Elsewhere they are not ours.
        if (!moving && within === null && !onPanel) {
            return false;
        }

        const at = visible.findIndex((row) => row.key === (within ?? currentKey));
        const row = visible[Math.max(at, 0)];

        if (row === undefined) {
            return false;
        }

        if (moving) {
            const next = visible[letter === "j" ? Math.min(at + 1, visible.length - 1) : Math.max(at - 1, 0)] ?? row;

            setCurrent(next.key);
            openOnly(next.key);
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

            openOnly(row.key);
            setCurrent(row.key);
            setReplyWanted((known) => {
                return { key: row.key, token: known.token + 1 };
            });

            return true;
        }

        if (!canDismiss(row, moves)) {
            return false;
        }

        openOnly(row.key);
        setCurrent(row.key);
        openForm(row.key);

        return true;
    };

    const { onKeyDown, root } = useTabKeys(handleKey);

    const coverage = coverageOf(found.reading, headSha);
    const writing = guide.data?.guide.status === "generating" ? guide.data.guide.source : undefined;
    let generating: "computer" | "neore" | null = null;

    if (writing !== undefined) {
        generating = writing === "host" ? "computer" : "neore";
    }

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
    const hiddenParts: ReadonlyArray<readonly [number, (n: number) => string]> = [
        [hidden.filter((row) => row.severity === "must_fix").length, (n: number) => t({ message: plural(n, { one: "# must fix", other: "# must fix" }) })],
        [
            hidden.filter((row) => row.severity === "should_fix").length,
            (n: number) => t({ message: plural(n, { one: "# should fix", other: "# should fix" }) }),
        ],
        [hidden.filter((row) => row.severity === "minor").length, (n: number) => t({ message: plural(n, { one: "# minor", other: "# minor" }) })],
        [hidden.filter((row) => row.severity === null).length, (n: number) => t({ message: plural(n, { one: "# comment", other: "# comments" }) })],
    ];
    const hiddenText = hiddenParts.flatMap(([n, say]) => (n > 0 ? [say(n)] : [])).join(", ");
    const problems = incompleteSources(sources);
    const allRead = open.state === "known" && open.count === 0;
    // Of a reading of an earlier commit nobody can say that: pushes have come since.
    const isLatest = coverage.kind !== "none" && !coverage.newer;
    const newCount = isLatest ? shelves.newSinceLastPush : 0;
    const sinceLastPush = isLatest ? shelves.sinceLastPush : 0;
    const toggleShelf = (shelf: "dismissed" | "settled") =>
        setShelfOpen((known) => (shelf === "settled" ? { ...known, settled: !known.settled } : { ...known, dismissed: !known.dismissed }));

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
                            <span className="min-w-0 flex-1 break-words" id={undoDescriptionId}>
                                {undo.line.kind === "thread" ? t`Dismissed and closed: ${undo.line.title}` : t`Dismissed: ${undo.line.title}`}
                            </span>
                            <Button
                                aria-describedby={undoDescriptionId}
                                className={TOUCH}
                                onClick={async () => await doing.reopen(undo.line, "undo")}
                                ref={undoButton}
                                size="sm"
                                type="button"
                                variant="outline"
                            >
                                {t`Undo`}
                            </Button>
                            {undo.line.kind === "thread" && (
                                <span className={SHELF_NOTE}>{t`Undoing opens the thread again. The reply you posted stays on ${hostLabel}.`}</span>
                            )}
                            {doing.failures[undo.line.key] !== undefined && (
                                <span className="text-destructive w-full text-xs" role="alert">
                                    {doing.failures[undo.line.key]?.text}
                                </span>
                            )}
                        </div>
                    )}
                    <section aria-labelledby={`${headingId}-open`} className="space-y-2" ref={setColumn}>
                        <ShelfHeader
                            count={openText}
                            id={`${headingId}-open`}
                            {...(newCount > 0 && {
                                note: t({ message: plural(newCount, { one: "# is new since the last push", other: "# are new since the last push" }) }),
                            })}
                        >
                            {t({ context: "findings that are open", message: "Open" })}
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
                                        code={source}
                                        current={row.key === currentKey}
                                        dismissing={dismissing.has(row.key)}
                                        dismissPending={doing.busy.has(row.key)}
                                        drawsCards={drawsCards(row)}
                                        failure={doing.failures[row.key] ?? null}
                                        fixPending={work.isPending}
                                        hostLabel={hostLabel}
                                        key={row.key}
                                        moves={moves}
                                        notice={doing.notices[row.key] ?? null}
                                        onAddToReview={
                                            row.finding !== undefined &&
                                            row.standing.kind === "open" &&
                                            !row.finding.inReview &&
                                            canLineComment &&
                                            row.finding.lastReadSha === headSha &&
                                            !stale
                                                ? async () => await doing.addToReview(row)
                                                : undefined
                                        }
                                        onCancelDismiss={() => closeForm(row.key)}
                                        onClose={async () => await doing.close(row)}
                                        onDismiss={async (reason, note) => await doing.dismiss(row, reason, note)}
                                        onFix={async () => await fix(row)}
                                        onStartDismiss={() => openForm(row.key)}
                                        onToggle={() => {
                                            setCurrent(row.key);

                                            if (isOpen(row.key)) {
                                                setExpanded((known) => {
                                                    return { ...known, [row.key]: false };
                                                });
                                            } else {
                                                openOnly(row.key);
                                            }
                                        }}
                                        open={isOpen(row.key)}
                                        replyWanted={replyWanted.key === row.key ? replyWanted.token : 0}
                                        row={row}
                                    />
                                ))}
                            </ul>
                        )}
                        {hidden.length > 0 && (
                            <Button className={TOUCH} onClick={() => setLimit(limit + FIRST_ROWS)} size="sm" type="button" variant="outline">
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
                                onToggle={() => toggleShelf("settled")}
                                open={shelfOpen.settled}
                            >
                                {t`Fixed or settled`}
                            </ShelfHeader>
                            {shelfOpen.settled && (
                                <ShelfRows
                                    failures={doing.failures}
                                    hostLabel={hostLabel}
                                    kind="settled"
                                    moves={moves}
                                    onReopen={async (line) => await doing.reopen(line, "shelf")}
                                    rows={shelves.settled}
                                />
                            )}
                        </section>
                    )}
                    {shelves.dismissed.length > 0 && (
                        <section aria-labelledby={`${headingId}-dismissed`} className="space-y-2">
                            <ShelfHeader
                                count={String(shelves.dismissed.length)}
                                id={`${headingId}-dismissed`}
                                onToggle={() => toggleShelf("dismissed")}
                                open={shelfOpen.dismissed}
                            >
                                {t`Dismissed`}
                            </ShelfHeader>
                            {shelfOpen.dismissed && (
                                <ShelfRows
                                    failures={doing.failures}
                                    hostLabel={hostLabel}
                                    kind="dismissed"
                                    moves={moves}
                                    onReopen={async (line) => await doing.reopen(line, "shelf")}
                                    rows={shelves.dismissed}
                                />
                            )}
                        </section>
                    )}
                </div>
            </NewCommentsContext>
        </DraftEditsContext>
    );
};

export default FindingsTab;

/** The tab's label: its name, and how many are open when that is known, also said in words. */
export const FindingsLabel = () => {
    const { t } = useLingui();
    const { open, reading } = useFoundFindings();

    // Before the first reading a 0 would look like "nothing wrong", when nobody has looked.
    if ((open.state !== "known" && open.state !== "at_least") || (open.count === 0 && reading === null)) {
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
