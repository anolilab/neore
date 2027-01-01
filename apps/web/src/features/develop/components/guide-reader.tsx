"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { ReviewThread } from "@neore/backend/source-control/types";
import { Button } from "@neore/ui/components/button";
import { Kbd } from "@neore/ui/components/kbd";
import { Progress } from "@neore/ui/components/progress";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { CaretRightIcon, CheckIcon } from "@phosphor-icons/react";
import type { KeyboardEvent } from "react";
import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { drawnHunksOf, handleReviewKey } from "@/features/keyboard/lib/review-keys";
import { isUserTypingInInput } from "@/features/keyboard/lib/text-entry";
import isImeKey from "@/lib/is-ime-key";

import type { PlannedStep, StepFile } from "../lib/guide-steps";
import { planSteps, stepsOfItems } from "../lib/guide-steps";
import { holdPlace } from "../lib/hold-place";
import type { PullRequestAddress } from "../lib/use-develop";
import type { FileTextReader } from "../lib/use-file-text";
import { useFileText } from "../lib/use-file-text";
import { useIsSideBySide } from "../lib/use-is-side-by-side";
import type { FileEntry } from "../lib/use-reviewed-files";
import { fileKeyOf, useReviewedFiles } from "../lib/use-reviewed-files";
import DiffView from "./diff-view";
import FailureNotice from "./failure-notice";
import type { GuideStopView } from "./guide-view";
import type { NewCommentStore } from "./new-comment-session";
import type { DraftCommentEntry } from "./review-diff";
import ReviewDiff from "./review-diff";

/** An open finding of Neore's own in the code of a step. */
export interface GuideFinding {
    id: string;
    line: number;
    path: string;
    severity: "minor" | "must_fix" | "should_fix" | null;
    side: "new" | "old";
    startLine: number | null;
    title: string;
}

const NO_FINDINGS: ReadonlyArray<GuideFinding> = [];

/** Steps whose code is drawn before the reader has scrolled anywhere. */
const FIRST_MOUNTED = 2;

/** Whether a key belongs to a field, a menu or a dialog, or to a diff (where the review keys keep their meaning). */
const KEEPS_KEYS =
    'input, textarea, select, dialog, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="menu"], [role="dialog"], [role="alertdialog"], [data-review-file], [data-copy-rows]';

const SEVERITY_RANK = { minor: 1, must_fix: 3, should_fix: 2 } as const;

interface CodeContext {
    address: PullRequestAddress;
    baseBranch: string;
    baseSha: string | undefined;
    capabilities: HostCapabilityReportInput;
    draftCommitId: string;
    draftsByKey: ReadonlyMap<string, DraftCommentEntry[]>;
    filesByPath: ReadonlyMap<string, FileEntry>;
    fileText: FileTextReader;
    findingsByPath: ReadonlyMap<string, GuideFinding[]>;
    firstStepOf: ReadonlyMap<string, number>;
    headSha: string;
    hostLabel: string;
    isSideBySide: boolean;
    locked: boolean;
    onOpenFile: (path: string) => void;
    pageOf: ReadonlyMap<string, number>;
    patchBase: string;
    patchBaseSha: string | undefined;
    patchSha: string;
    pullUrl: string;
    reviewable: boolean;
    reviewCommitId: string | undefined;
    showDiff: boolean;
    stale: boolean;
    threadsByKey: ReadonlyMap<string, ReviewThread[]>;
}

/** The set with `more` in it; the same set when they all are. */
const withAll = (known: ReadonlySet<number>, more: ReadonlyArray<number>): ReadonlySet<number> =>
    more.every((index) => known.has(index)) ? known : new Set([...known, ...more]);

/** The record without one key. */
const without = (record: Readonly<Record<string, boolean>>, key: string): Record<string, boolean> =>
    Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

/** The most severe of the findings' severities, `null` when none is known. */
const topSeverity = (findings: ReadonlyArray<GuideFinding>): GuideFinding["severity"] => {
    let top: GuideFinding["severity"] = null;

    for (const { severity } of findings) {
        if (severity !== null && (top === null || SEVERITY_RANK[severity] > SEVERITY_RANK[top])) {
            top = severity;
        }
    }

    return top;
};

const NONE_THREADS: ReviewThread[] = [];
const NONE_DRAFTS: DraftCommentEntry[] = [];

const FileHeader = ({ file, onOpenFile }: { file: FileEntry; onOpenFile: (path: string) => void }) => {
    const { t } = useLingui();

    return (
        <div className="border-border/50 flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 text-xs">
            <span className="min-w-32 flex-1 truncate font-mono" data-review-file-target="" tabIndex={-1}>
                {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
            </span>
            <span className="text-success-foreground font-mono">+{file.additions}</span>
            <span className="text-destructive font-mono">−{file.deletions}</span>
            <Button className="h-auto px-1 py-0.5 text-xs" onClick={() => onOpenFile(file.path)} type="button" variant="link">
                {t`Open in Files`}
            </Button>
        </div>
    );
};

/** One file's diff, whole, or only the hunks `part` names. */
const DiffOf = ({ ctx, entry, file, whole }: { ctx: CodeContext; entry: StepFile; file: FileEntry; whole: boolean }) => {
    const { t } = useLingui();

    if (!ctx.showDiff) {
        return <p className="text-muted-foreground px-4 py-3 text-xs">{t`Diffs are not available from this host.`}</p>;
    }

    if (file.patch === null) {
        return <p className="text-muted-foreground px-4 py-3 text-xs">{t`The host sent no diff for this file (binary, or too large for it).`}</p>;
    }

    if (file.patch === "") {
        return <p className="text-muted-foreground px-4 py-3 text-xs">{t`No lines changed: the file is empty, or it was only renamed.`}</p>;
    }

    if (!ctx.reviewable) {
        return (
            <DiffView
                baseBranch={ctx.baseBranch}
                baseSha={ctx.baseSha}
                headSha={ctx.headSha}
                isSideBySide={ctx.isSideBySide}
                patch={file.patch}
                patchBase={ctx.patchBase}
                patchBaseSha={ctx.patchBaseSha}
                patchSha={ctx.patchSha}
                path={file.path}
                pullUrl={ctx.pullUrl}
                stale={ctx.stale}
            />
        );
    }

    const key = fileKeyOf(file);

    return (
        <ReviewDiff
            address={ctx.address}
            baseBranch={ctx.baseBranch}
            baseSha={ctx.baseSha}
            capabilities={ctx.capabilities}
            draftComments={ctx.draftsByKey.get(key) ?? NONE_DRAFTS}
            draftCommitId={ctx.draftCommitId}
            filesPage={ctx.pageOf.get(key) ?? 1}
            fileText={ctx.fileText}
            headSha={ctx.headSha}
            hostLabel={ctx.hostLabel}
            isSideBySide={ctx.isSideBySide}
            locked={ctx.locked}
            part={whole ? undefined : { claimed: entry.claimed, hunks: entry.hunks, isFirst: entry.isFirst, marked: ctx.findingsByPath.get(file.path) }}
            patch={file.patch}
            patchBase={ctx.patchBase}
            patchBaseSha={ctx.patchBaseSha}
            patchSha={ctx.patchSha}
            path={file.path}
            pullUrl={ctx.pullUrl}
            reviewCommitId={ctx.reviewCommitId}
            stale={ctx.stale}
            threads={ctx.threadsByKey.get(key) ?? NONE_THREADS}
        />
    );
};

/** Says, and leads to, the step that shows lines this one names again. */
const ShownIn = ({ goTo, steps }: { goTo: (step: number) => void; steps: ReadonlyArray<{ count: number; step: number }> }) => {
    const { t } = useLingui();

    return (
        <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 px-4 py-2 text-xs">
            {steps.map(({ step }) => (
                <span className="flex items-center gap-1" key={step}>
                    {t`Shown in step ${step}`}
                    <Button className="h-auto px-1 py-0.5 text-xs" onClick={() => goTo(step - 1)} type="button" variant="link">
                        {t`Go to step ${step}`}
                    </Button>
                </span>
            ))}
        </p>
    );
};

/** A file of a list step (mechanical changes, files the guide did not place): its diff opens on request and stays mounted once opened. */
const ListFile = ({ ctx, entry, goTo }: { ctx: CodeContext; entry: StepFile; goTo: (step: number) => void }) => {
    const { t } = useLingui();
    const [open, setOpen] = useState(false);
    const [everOpened, setEverOpened] = useState(false);
    const file = ctx.filesByPath.get(entry.path);

    return (
        <li className="border-border/50 border-b last:border-b-0">
            <div className="flex flex-wrap items-center gap-x-3">
                <Button
                    aria-expanded={open}
                    className="hover:bg-foreground/5 h-auto min-w-0 flex-1 justify-start gap-2 rounded-none px-3 py-2 text-left font-mono text-xs"
                    disabled={file === undefined}
                    onClick={() => {
                        setOpen(!open);
                        setEverOpened(true);
                    }}
                    type="button"
                    variant="ghost"
                >
                    <CaretRightIcon aria-hidden className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")} />
                    <span className="truncate">{entry.path}</span>
                </Button>
                {file !== undefined && (
                    <span className="flex gap-2 pe-3 font-mono text-xs">
                        <span className="text-success-foreground">+{file.additions}</span>
                        <span className="text-destructive">−{file.deletions}</span>
                    </span>
                )}
            </div>
            {entry.shownIn.length > 0 ? (
                <ShownIn goTo={goTo} steps={entry.shownIn} />
            ) : (
                <div className="border-border/50 border-t bg-[var(--surface-code)]" hidden={!open}>
                    {file !== undefined && everOpened && <DiffOf ctx={ctx} entry={entry} file={file} whole />}
                </div>
            )}
            {file === undefined && <p className="text-muted-foreground px-4 pb-2 text-xs">{t`This file is not among the changes read for this guide.`}</p>}
        </li>
    );
};

/** The code of one step, below its heading. Memoized on what it draws, so moving the current step draws none of the diffs again. */
const StepCode = memo(({ ctx, goTo, isMounted, step }: { ctx: CodeContext; goTo: (step: number) => void; isMounted: boolean; step: PlannedStep }) => {
    const { t } = useLingui();
    const pressed = useRef<Element | null>(null);

    if (!isMounted) {
        return <Skeleton aria-label={t`Loading the code of this step`} className="h-40 w-full rounded-xl" role="status" />;
    }

    if (step.isList) {
        return (
            <ul className="surface-raised overflow-hidden rounded-xl">
                {step.files.map((entry) => (
                    <ListFile ctx={ctx} entry={entry} goTo={goTo} key={entry.path} />
                ))}
            </ul>
        );
    }

    return (
        <div
            className="space-y-3"
            onKeyDown={(event) => {
                const list = event.currentTarget;

                handleReviewKey(event, {
                    count: list.querySelectorAll("[data-review-file]").length,
                    hunksOf: drawnHunksOf(list),
                    isPart: true,
                    pressed: pressed.current,
                });
            }}
            onMouseDown={(event) => {
                pressed.current = event.target as Element;
            }}
            role="presentation"
        >
            {step.files.map((entry) => {
                const file = ctx.filesByPath.get(entry.path);

                if (file === undefined) {
                    return null;
                }

                const showsDiff = entry.hunks.size > 0 || entry.isFirst;

                return (
                    <div className="surface-raised overflow-hidden rounded-xl" data-review-file="" key={entry.path}>
                        <FileHeader file={file} onOpenFile={ctx.onOpenFile} />
                        {showsDiff && (
                            <div className="bg-[var(--surface-code)] outline-none" data-review-panel="" tabIndex={-1}>
                                <DiffOf ctx={ctx} entry={entry} file={file} whole={false} />
                            </div>
                        )}
                        {entry.shownIn.length > 0 && <ShownIn goTo={goTo} steps={entry.shownIn} />}
                        {!showsDiff && entry.shownIn.length === 0 && ctx.firstStepOf.get(entry.path) !== undefined && (
                            <ShownIn goTo={goTo} steps={[{ count: 0, step: (ctx.firstStepOf.get(entry.path) as number) + 1 }]} />
                        )}
                    </div>
                );
            })}
        </div>
    );
});

StepCode.displayName = "StepCode";

interface ReaderStep {
    explanation: string;
    fileCount: number;
    id: string | null;
    kind: GuideStopView["kind"];
    plan: PlannedStep | undefined;
    title: string;
}

/**
 * The guide as a reading: its steps beside, and under one another, each step's code with the hunks it names open. The diff of a file is
 * given whole to every step that shows some of it; the part says which hunks this one draws, so no comment and no line appears twice.
 */
const GuideReader = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    findings = NO_FINDINGS,
    guide,
    headSha,
    hostLabel,
    newCommentStore,
    onFinish,
    onMark,
    onOpenFile,
    onRewrite,
    pullUrl,
    readStops,
    refreshing = false,
    showDiff,
    stale = false,
}: {
    address: PullRequestAddress;
    baseBranch: string;
    baseSha: string | undefined;
    capabilities: HostCapabilityReportInput;
    /** The open findings, threads and comments that have a line: a step says how many of them its code holds. */
    findings?: ReadonlyArray<GuideFinding>;
    guide: { headSha: string; id: string; stops: ReadonlyArray<GuideStopView> };
    /** The pull request's current head. */
    headSha: string;
    hostLabel: string;
    newCommentStore: NewCommentStore;
    /** The last step's button finishes the review. */
    onFinish?: () => void;
    /** Stores a read mark; `false` when it could not be saved. */
    onMark: (stopId: string, read: boolean) => Promise<boolean>;
    onOpenFile: (path: string) => void;
    /** Takes the person to where the guide is written again. */
    onRewrite: () => void;
    pullUrl: string;
    readStops: ReadonlyArray<string>;
    refreshing?: boolean;
    showDiff: boolean;
    stale?: boolean;
}) => {
    const { t } = useLingui();
    const reviewed = useReviewedFiles({ address, baseBranch, baseSha, capabilities, headSha, newCommentStore });
    const { files, listed, patchSha } = reviewed;
    const fileText = useFileText(address);
    const [column, setColumn] = useState<HTMLDivElement | null>(null);
    const isSideBySide = useIsSideBySide(column) === true;

    const loadedOther = files.data !== undefined && patchSha !== guide.headSha;
    const loadingMore = files.data === undefined || files.hasNextPage || files.isFetchingNextPage;
    const { failure } = files;
    const codeReady = !loadedOther && !loadingMore && failure === undefined;
    const kindLabels = { core: t`Core change`, dependent: t`Depends on it`, mechanical: t`Mechanical changes`, uncovered: t`Not covered by the guide` };

    const plan = useMemo(
        () => (codeReady ? planSteps(guide.stops, listed, t`Not placed by the guide`) : undefined),
        // `t` is stable for a locale; the plan does not depend on it otherwise.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [codeReady, guide.stops, listed],
    );
    const steps = useMemo<ReaderStep[]>(() => {
        const fromStops = guide.stops.map((stop, index): ReaderStep => {
            return {
                explanation: stop.explanation,
                fileCount: stop.files.length,
                id: stop.id,
                kind: stop.kind,
                plan: plan?.[index],
                title: stop.title === "" ? kindLabels[stop.kind] : stop.title,
            };
        });
        const extra = (plan ?? []).slice(guide.stops.length).map((step): ReaderStep => {
            return { explanation: "", fileCount: step.files.length, id: null, kind: step.kind, plan: step, title: step.title };
        });

        return [...fromStops, ...extra];
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [guide.stops, plan]);

    const [overlay, setOverlay] = useState<Readonly<Record<string, boolean>>>({});
    const [markFailed, setMarkFailed] = useState(false);
    const isRead = (step: ReaderStep): boolean => step.id !== null && (overlay[step.id] ?? readStops.includes(step.id));
    const markable = steps.filter((step) => step.id !== null);
    const readCount = markable.filter((step) => isRead(step)).length;

    const [current, setCurrent] = useState(0);
    const [mounted, setMounted] = useState<ReadonlySet<number>>(() => new Set(Array.from({ length: FIRST_MOUNTED }, (_, index) => index)));
    const currentRef = useRef(0);
    const sections = useRef<Map<number, HTMLElement>>(new Map());
    const headings = useRef<Map<number, HTMLElement>>(new Map());
    const pinnedUntil = useRef(0);
    const hasObserver = typeof IntersectionObserver !== "undefined";

    useEffect(() => {
        currentRef.current = current;
    });

    const goTo = useCallback((index: number) => {
        const last = sections.current.size - 1;
        const target = Math.max(0, Math.min(index, last));

        pinnedUntil.current = Date.now() + 800;
        flushSync(() => {
            setCurrent(target);
            setMounted((known) => new Set([...known, target, target + 1]));
        });
        sections.current.get(target)?.scrollIntoView({ block: "start" });
        headings.current.get(target)?.focus({ preventScroll: true });
    }, []);

    // Scrolling moves the current step: the step that stands in a band near the top of the window.
    useEffect(() => {
        if (!hasObserver) {
            return undefined;
        }

        const inBand = new Set<number>();
        const observer = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    const index = Number((entry.target as HTMLElement).dataset.stepIndex);

                    if (entry.isIntersecting) {
                        inBand.add(index);
                    } else {
                        inBand.delete(index);
                    }
                }

                if (Date.now() < pinnedUntil.current || inBand.size === 0) {
                    return;
                }

                setCurrent(Math.max(...inBand));
            },
            { rootMargin: "-15% 0px -75% 0px" },
        );

        for (const section of sections.current.values()) {
            observer.observe(section);
        }

        return () => observer.disconnect();
    }, [hasObserver, steps.length]);

    const mountNear = useEffectEvent((near: number[]): void => {
        const anchor = headings.current.get(currentRef.current);
        const restore = anchor !== undefined && near.some((index) => index < currentRef.current) ? holdPlace(anchor) : undefined;

        flushSync(() => setMounted((known) => withAll(known, near)));
        restore?.();
    });

    // Only the steps near the window draw their diffs, and keep them once drawn: a comment typed in one is not lost by scrolling on.
    useEffect(() => {
        if (!hasObserver) {
            return undefined;
        }

        const observer = new IntersectionObserver(
            (entries) => {
                const near = entries.filter((entry) => entry.isIntersecting).map((entry) => Number((entry.target as HTMLElement).dataset.stepIndex));

                if (near.length === 0) {
                    return;
                }

                mountNear(near);
            },
            { rootMargin: "100% 0px" },
        );

        for (const section of sections.current.values()) {
            observer.observe(section);
        }

        return () => observer.disconnect();
    }, [hasObserver, steps.length]);

    const isMounted = (index: number): boolean => !hasObserver || mounted.has(index);

    const saveMark = async (stopId: string, read: boolean): Promise<void> => {
        const before = overlay[stopId];

        setMarkFailed(false);
        setOverlay((known) => {
            return { ...known, [stopId]: read };
        });

        if (!(await onMark(stopId, read))) {
            setOverlay((known) => {
                const rest = without(known, stopId);

                return before === undefined ? rest : { ...rest, [stopId]: before };
            });
            setMarkFailed(true);
        }
    };

    const last = steps.length - 1;
    const atLast = current === last;
    const advance = async (index: number): Promise<void> => {
        const step = steps[index];

        if (step?.id !== null && step?.id !== undefined && !isRead(step)) {
            await saveMark(step.id, true);
        }

        if (index === last) {
            onFinish?.();
        } else {
            goTo(index + 1);
        }
    };

    // Each open finding goes to the step that shows its line.
    const findingSteps = useMemo(
        () =>
            plan === undefined
                ? []
                : stepsOfItems(
                      plan,
                      listed,
                      findings.map((finding) => {
                          return { line: finding.line, path: finding.path, side: finding.side };
                      }),
                  ),
        [findings, listed, plan],
    );
    const standing = (index: number): { count: number; top: GuideFinding["severity"] } => {
        const own = findings.filter((_, at) => findingSteps[at] === index);

        return { count: own.length, top: topSeverity(own) };
    };
    const severityWords = { minor: t`Minor`, must_fix: t`Must fix`, should_fix: t`Should fix` };
    const withoutCode = (index: number) => {
        if (loadedOther || failure !== undefined) {
            return (
                <ul className="text-muted-foreground space-y-1 font-mono text-xs">
                    {guide.stops[index]?.files.map((file) => (
                        <li key={file.path}>{file.path}</li>
                    ))}
                </ul>
            );
        }

        return <Skeleton aria-label={t`Loading the code of this step`} className="h-24 w-full rounded-xl" role="status" />;
    };
    const press = (item: ReaderStep, index: number): Promise<void> => (item.id === null || isRead(item) ? advance(index) : saveMark(item.id, true));
    const standingText = (index: number): string | null => {
        const { count, top } = standing(index);

        if (count === 0) {
            return null;
        }

        const noun = count === 1 ? t`1 open finding` : t`${count} open findings`;

        return top === null ? noun : `${noun} · ${severityWords[top]}`;
    };

    const filesByPath = useMemo(() => new Map(listed.map((file) => [file.path, file])), [listed]);
    const findingsByPath = useMemo(() => new Map(findings.map(({ path }) => [path, findings.filter((finding) => finding.path === path)] as const)), [findings]);
    const firstStepOf = useMemo(() => {
        const first = new Map<string, number>();

        const planned = plan ?? [];

        for (const [index, step] of planned.entries()) {
            for (const file of step.files) {
                if (!first.has(file.path)) {
                    first.set(file.path, index);
                }
            }
        }

        return first;
    }, [plan]);
    const threadsByKey = reviewed.threadGroups.byFile;
    const draftsByKey = reviewed.draftGroups.byFile;
    const locked = reviewed.draft.data?.submitting === true;
    const context = useMemo<CodeContext>(() => {
        return {
            address,
            baseBranch,
            baseSha,
            capabilities,
            draftCommitId: reviewed.draftCommitId,
            draftsByKey: draftsByKey as ReadonlyMap<string, DraftCommentEntry[]>,
            fileText,
            filesByPath,
            findingsByPath,
            firstStepOf,
            headSha,
            hostLabel,
            isSideBySide,
            locked,
            onOpenFile,
            pageOf: reviewed.pageOf,
            patchBase: reviewed.patchBase,
            patchBaseSha: reviewed.patchBaseSha,
            patchSha,
            pullUrl,
            reviewable: reviewed.reviewable && isHostCapabilityAvailable(capabilities, "review.lineComments"),
            reviewCommitId: reviewed.reviewCommitId,
            showDiff,
            stale: stale || refreshing,
            threadsByKey: threadsByKey as ReadonlyMap<string, ReviewThread[]>,
        };
    }, [
        address,
        baseBranch,
        baseSha,
        capabilities,
        draftsByKey,
        fileText,
        filesByPath,
        findingsByPath,
        firstStepOf,
        headSha,
        hostLabel,
        isSideBySide,
        locked,
        onOpenFile,
        patchSha,
        pullUrl,
        refreshing,
        reviewed.draftCommitId,
        reviewed.pageOf,
        reviewed.patchBase,
        reviewed.patchBaseSha,
        reviewed.reviewable,
        reviewed.reviewCommitId,
        showDiff,
        stale,
        threadsByKey,
    ]);

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented || isImeKey(event.nativeEvent)) {
            return;
        }

        const key = event.key.toLowerCase();
        const target = event.target as Element;

        if ((key !== "j" && key !== "k") || isUserTypingInInput(event.nativeEvent) || target.closest(KEEPS_KEYS) !== null) {
            return;
        }

        event.preventDefault();
        goTo(current + (key === "j" ? 1 : -1));
    };

    const step = steps[current];
    const actionLabel = (index: number): string => {
        const done = steps[index] !== undefined && isRead(steps[index]);

        if (index === last) {
            return done ? t`Finish the review` : t`Read, finish the review`;
        }

        return done ? t`Next step` : t`Read, next step`;
    };
    const fileCountText = (count: number) => <Plural one="# file" other="# files" value={count} />;

    return (
        <div className="space-y-3" onKeyDown={onKeyDown} role="presentation">
            {loadedOther && (
                <div className="border-warning/30 bg-warning/10 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-sm" role="note">
                    <span>{t`The code loaded is of another commit than the one this guide was written for, so the steps are shown without it.`}</span>
                    <Button onClick={onRewrite} size="sm" type="button" variant="outline">
                        {t`Write it again`}
                    </Button>
                </div>
            )}
            {failure !== undefined && (
                <>
                    <FailureNotice label={hostLabel} status={failure} />
                    <Button onClick={() => files.retry()} type="button" variant="outline">
                        {t`Try again`}
                    </Button>
                </>
            )}
            {markFailed && (
                <p className="text-destructive text-sm" role="alert">
                    {t`Your mark could not be saved. Try again.`}
                </p>
            )}
            <div
                className="bg-surface-main border-border/50 sticky top-0 z-10 -mx-4 flex items-center justify-between gap-3 border-b px-4 py-2 text-sm md:-mx-6 md:px-6 lg:hidden"
                data-guide-phone-bar=""
            >
                <span className="min-w-0 truncate font-medium">{step === undefined ? "" : t`Step ${current + 1}: ${step.title}`}</span>
                <span className="text-muted-foreground shrink-0">{t`${readCount} of ${markable.length} read`}</span>
            </div>
            <div className="grid gap-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
                <nav
                    aria-label={t`Steps of the guide`}
                    className="hidden lg:sticky lg:top-4 lg:block lg:max-h-[calc(100dvh-2rem)] lg:self-start lg:overflow-y-auto"
                >
                    <div className="surface-raised space-y-3 rounded-xl p-3">
                        <div className="flex items-center gap-3 text-xs">
                            <Progress aria-label={t`Steps read`} max={Math.max(markable.length, 1)} value={readCount} />
                            <span className="text-muted-foreground shrink-0">{t`${readCount} of ${markable.length} read`}</span>
                        </div>
                        <ol aria-label={t`Reading order`} className="space-y-1">
                            {steps.map((item, index) => {
                                const isCurrent = index === current;
                                const note = standingText(index);

                                return (
                                    <li className={cn("rounded-lg", isCurrent && "bg-muted")} key={item.id ?? `extra-${String(index)}`}>
                                        <button
                                            aria-current={isCurrent ? "step" : undefined}
                                            className="focus-visible:ring-ring flex w-full items-start gap-2 rounded-lg p-2 text-start text-sm outline-none focus-visible:ring-2"
                                            onClick={() => goTo(index)}
                                            type="button"
                                        >
                                            <span className="text-muted-foreground w-4 shrink-0 text-xs">{index + 1}</span>
                                            <span className="min-w-0 flex-1">
                                                <span className={cn("block break-words", isCurrent && "font-medium")}>{item.title}</span>
                                                <span className="text-muted-foreground block text-xs">
                                                    {kindLabels[item.kind]} · {fileCountText(item.fileCount)}
                                                    {isRead(item) && (
                                                        <>
                                                            {" · "}
                                                            <span className="inline-flex items-center gap-0.5">
                                                                <CheckIcon aria-hidden className="size-3" />
                                                                {t`Read`}
                                                            </span>
                                                        </>
                                                    )}
                                                </span>
                                                {note !== null && <span className="text-muted-foreground block text-xs">{note}</span>}
                                            </span>
                                        </button>
                                        {isCurrent && (
                                            <div className="space-y-2 px-2 ps-8 pb-2">
                                                {item.explanation !== "" && <p className="text-sm break-words whitespace-pre-wrap">{item.explanation}</p>}
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <Button
                                                        aria-keyshortcuts="J"
                                                        onClick={() => {
                                                            advance(index);
                                                        }}
                                                        type="button"
                                                    >
                                                        {actionLabel(index)}
                                                        {!atLast && <Kbd aria-hidden>J</Kbd>}
                                                    </Button>
                                                    {isRead(item) && item.id !== null && (
                                                        <Button
                                                            onClick={() => {
                                                                saveMark(item.id as string, false);
                                                            }}
                                                            size="sm"
                                                            type="button"
                                                            variant="ghost"
                                                        >
                                                            {t`Mark as not read`}
                                                        </Button>
                                                    )}
                                                </div>
                                            </div>
                                        )}
                                    </li>
                                );
                            })}
                        </ol>
                    </div>
                </nav>
                <div className="min-w-0 space-y-6" ref={setColumn}>
                    {steps.map((item, index) => {
                        const note = standingText(index);

                        return (
                            <section
                                aria-labelledby={`guide-step-${String(index)}`}
                                className="space-y-3"
                                data-step-index={index}
                                key={item.id ?? `extra-${String(index)}`}
                                ref={(element) => {
                                    if (element === null) {
                                        sections.current.delete(index);
                                    } else {
                                        sections.current.set(index, element);
                                    }
                                }}
                            >
                                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                                    <h3
                                        className="focus-visible:ring-ring scroll-mt-4 text-sm font-medium outline-none focus-visible:ring-2"
                                        id={`guide-step-${String(index)}`}
                                        ref={(element) => {
                                            if (element === null) {
                                                headings.current.delete(index);
                                            } else {
                                                headings.current.set(index, element);
                                            }
                                        }}
                                        tabIndex={-1}
                                    >
                                        {index + 1}. {item.title}
                                    </h3>
                                    {isRead(item) && <span className="text-muted-foreground text-xs">{t`Read`}</span>}
                                    {note !== null && <span className="text-muted-foreground text-xs">{note}</span>}
                                </div>
                                {item.explanation !== "" && <p className="text-sm break-words whitespace-pre-wrap lg:hidden">{item.explanation}</p>}
                                {item.plan === undefined ? (
                                    withoutCode(index)
                                ) : (
                                    <StepCode ctx={context} goTo={goTo} isMounted={isMounted(index)} step={item.plan} />
                                )}
                                <div className="lg:hidden">
                                    <Button
                                        onClick={() => {
                                            press(item, index);
                                        }}
                                        type="button"
                                        variant="outline"
                                    >
                                        {isRead(item) ? t`Next step` : t`Mark as read`}
                                    </Button>
                                </div>
                            </section>
                        );
                    })}
                </div>
            </div>
        </div>
    );
};

export default GuideReader;
