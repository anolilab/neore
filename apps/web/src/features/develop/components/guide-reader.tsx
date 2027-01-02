"use client";

import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { Button } from "@neore/ui/components/button";
import { Kbd } from "@neore/ui/components/kbd";
import { Progress } from "@neore/ui/components/progress";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { CaretRightIcon, CheckIcon } from "@phosphor-icons/react";
import { memo, useMemo, useRef, useState } from "react";

import { drawnHunksOf, handleReviewKey } from "@/features/keyboard/lib/review-keys";

import type { PlannedStep, StepFile } from "../lib/guide-steps";
import { planSteps, stepsOfItems } from "../lib/guide-steps";
import { createPartOpens, PartOpensContext } from "../lib/part-opens";
import { bareLetter } from "../lib/queue-keys";
import { TOUCH } from "../lib/touch";
import type { CodeSource } from "../lib/use-code-source";
import { useCodeSource } from "../lib/use-code-source";
import type { PullRequestAddress } from "../lib/use-develop";
import { useSeverityWords } from "../lib/use-finding-words";
import { useStepReader } from "../lib/use-step-reader";
import { useTabKeys } from "../lib/use-tab-keys";
import FailureNotice from "./failure-notice";
import FilePart, { FileDiff } from "./file-part";
import type { GuideStopView } from "./guide-view";
import type { NewCommentStore } from "./new-comment-session";
import SeverityIcon from "./severity-icon";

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

const SEVERITY_RANK = { minor: 1, must_fix: 3, should_fix: 2 } as const;

/** What the code of a step is drawn from: the page's, and what says which finding and which step a file belongs to. */
interface StepContext extends CodeSource {
    findingsByPath: ReadonlyMap<string, GuideFinding[]>;
    firstStepOf: ReadonlyMap<string, number>;
}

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

/** Says, and leads to, the step that shows lines this one names again. */
const ShownIn = ({ goTo, steps }: { goTo: (step: number) => void; steps: ReadonlyArray<{ step: number }> }) => {
    const { t } = useLingui();

    return (
        <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 px-4 py-2 text-xs">
            {steps.map(({ step }) => (
                <span className="flex items-center gap-1" key={step}>
                    {t`Shown in step ${step}`}
                    <Button className={`h-auto px-1 py-0.5 text-xs ${TOUCH}`} onClick={() => goTo(step - 1)} type="button" variant="link">
                        {t`Go to step ${step}`}
                    </Button>
                </span>
            ))}
        </p>
    );
};

/** A file of a list step (mechanical changes, files the guide did not place): its diff opens on request and stays mounted once opened. */
const ListFile = ({ ctx, entry, goTo }: { ctx: StepContext; entry: StepFile; goTo: (step: number) => void }) => {
    const { t } = useLingui();
    const [open, setOpen] = useState(false);
    const [everOpened, setEverOpened] = useState(false);
    const file = ctx.filesByPath.get(entry.path);
    const elsewhere = entry.shownIn.length > 0;
    const size =
        file === undefined ? null : (
            <span className="flex gap-2 pe-3 font-mono text-xs">
                <span className="text-success-foreground">+{file.additions}</span>
                <span className="text-destructive">−{file.deletions}</span>
            </span>
        );

    return (
        <li className="border-border/50 border-b last:border-b-0">
            <div className="flex flex-wrap items-center gap-x-3">
                {elsewhere ? (
                    // Another step shows the file: there is nothing here to open.
                    <span className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 font-mono text-xs">
                        <span className="truncate">{entry.path}</span>
                    </span>
                ) : (
                    <Button
                        aria-expanded={open}
                        className={cn(
                            "hover:bg-foreground/5 h-auto min-w-0 flex-1 justify-start gap-2 rounded-none px-3 py-2 text-start font-mono text-xs",
                            TOUCH,
                        )}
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
                )}
                {size}
            </div>
            {elsewhere ? (
                <ShownIn goTo={goTo} steps={entry.shownIn} />
            ) : (
                <div className="border-border/50 border-t bg-[var(--surface-code)]" hidden={!open}>
                    {file !== undefined && everOpened && <FileDiff file={file} source={ctx} />}
                </div>
            )}
            {file === undefined && <p className="text-muted-foreground px-4 pb-2 text-xs">{t`This file is not among the changes read for this guide.`}</p>}
        </li>
    );
};

/** The code of one step, below its heading. Memoized on what it draws, so moving the current step draws none of the diffs again. */
const StepCode = memo(
    ({ ctx, goTo, index, isMounted, step }: { ctx: StepContext; goTo: (step: number) => void; index: number; isMounted: boolean; step: PlannedStep }) => {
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
                    const first = ctx.firstStepOf.get(entry.path);
                    const marked = ctx.findingsByPath.get(file.path);
                    const shownIn = !showsDiff && entry.shownIn.length === 0 && first !== undefined ? [{ step: first + 1 }] : entry.shownIn;

                    return (
                        <FilePart
                            file={file}
                            key={entry.path}
                            part={{
                                claimedBy: entry.claimedBy,
                                hunks: entry.hunks,
                                id: index,
                                isFirst: entry.isFirst,
                                ...(marked !== undefined && { marked }),
                                onGoTo: goTo,
                            }}
                            shows={showsDiff}
                            source={ctx}
                        >
                            {shownIn.length > 0 && <ShownIn goTo={goTo} steps={shownIn} />}
                        </FilePart>
                    );
                })}
            </div>
        );
    },
);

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
    isOutdated = false,
    onRewrite,
    pullUrl,
    readStops,
    refreshing = false,
    showDiff,
    stale = false,
    startAt,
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
    /** The page already says that the guide is of an earlier commit: the reader does not say it a second time. */
    isOutdated?: boolean;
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

    /**
     * The step the reader was sent to, counted from 1 (the one "Go on with step N" names): the reading starts there and focus goes to its heading.
     * Without it the reading starts at the first step that is not read, and focus stays where it was.
     */
    startAt?: number;
}) => {
    const { t } = useLingui();
    const severityWords = useSeverityWords();
    const { files, listed, patchSha, setColumn, source } = useCodeSource({
        address,
        baseBranch,
        baseSha,
        capabilities,
        headSha,
        hostLabel,
        newCommentStore,
        onOpenFile,
        pullUrl,
        refreshing,
        showDiff,
        stale,
    });
    const [opens] = useState(createPartOpens);

    const loadedOther = files.data !== undefined && patchSha !== guide.headSha;
    const { failure } = files;
    const codeReady = source.filesState === "loaded" && !loadedOther;
    const kindLabels = { core: t`Core change`, dependent: t`Depends on it`, mechanical: t`Mechanical changes`, uncovered: t`Not covered by the guide` };

    const plan = useMemo(() => (codeReady ? planSteps(guide.stops, listed, t`Not placed by the guide`) : undefined), [codeReady, guide.stops, listed, t]);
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
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `kindLabels` is rebuilt on every render and changes only with the locale, which `plan` follows through `t`
    }, [guide.stops, plan]);

    const [overlay, setOverlay] = useState<Readonly<Record<string, boolean>>>({});
    const [markFailed, setMarkFailed] = useState(false);
    const isRead = (step: ReaderStep): boolean => step.id !== null && (overlay[step.id] ?? readStops.includes(step.id));
    const markable = steps.filter((step) => step.id !== null);
    const readCount = markable.filter((step) => isRead(step)).length;

    const { current, goTo, headingRef, isMounted, sectionRef } = useStepReader({
        count: steps.length,
        focusStart: startAt !== undefined,
        start:
            startAt === undefined
                ? Math.max(
                      0,
                      guide.stops.findIndex((stop) => !readStops.includes(stop.id)),
                  )
                : Math.max(0, Math.min(startAt - 1, guide.stops.length - 1)),
    });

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
    const standingText = (index: number): string | null => {
        const { count, top } = standing(index);

        if (count === 0) {
            return null;
        }

        const noun = t({ message: plural(count, { one: "# open finding", other: "# open findings" }) });

        return top === null ? noun : `${noun} · ${severityWords[top]}`;
    };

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
    const context = useMemo<StepContext>(() => {
        return { ...source, findingsByPath, firstStepOf };
    }, [findingsByPath, firstStepOf, source]);

    // J and K move between the steps, as they move between the findings; inside a diff they keep their own meaning.
    const { onKeyDown, root } = useTabKeys((event) => {
        const letter = bareLetter(event);

        if (letter !== "j" && letter !== "k") {
            return false;
        }

        goTo(current + (letter === "j" ? 1 : -1));

        return true;
    });

    const step = steps[current];
    /** What the step's button says and does, in both layouts: a step with a mark reads it, then goes on; the last one finishes the review. */
    const actionOf = (index: number): { label: string; run: () => void } => {
        const item = steps[index];
        const marks = item !== undefined && item.id !== null && !isRead(item);
        const label = ((): string => {
            if (index === last) {
                return marks ? t`Read, finish the review` : t`Finish the review`;
            }

            return marks ? t`Read, next step` : t`Next step`;
        })();

        return {
            label,
            run: () => {
                // A mark that was not saved says so here (`markFailed`).
                void advance(index);
            },
        };
    };
    const fileCountText = (count: number) => <Plural one="# file" other="# files" value={count} />;

    return (
        <PartOpensContext value={opens}>
            <div className="space-y-3" onKeyDown={onKeyDown} ref={root} role="presentation">
                {loadedOther && !isOutdated && (
                    <div
                        className="border-warning/30 bg-warning/10 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-sm"
                        role="note"
                    >
                        <span>{t`The code loaded is of another commit than the one this guide was written for, so the steps are shown without it.`}</span>
                        <Button className={TOUCH} onClick={onRewrite} size="sm" type="button" variant="outline">
                            {t`Write it again`}
                        </Button>
                    </div>
                )}
                {failure !== undefined && (
                    <>
                        <FailureNotice label={hostLabel} status={failure} />
                        <Button className={TOUCH} onClick={() => files.retry()} type="button" variant="outline">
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
                                    const { count, top } = standing(index);
                                    const note = standingText(index);
                                    const action = actionOf(index);

                                    return (
                                        <li className={cn("rounded-lg", isCurrent && "bg-muted")} key={item.id ?? `extra-${String(index)}`}>
                                            <button
                                                aria-current={isCurrent ? "step" : undefined}
                                                className="focus-visible:ring-ring flex w-full items-start gap-2 rounded-lg p-2 text-start text-sm outline-none focus-visible:ring-2 pointer-coarse:min-h-11"
                                                onClick={() => goTo(index)}
                                                type="button"
                                            >
                                                <span className="text-muted-foreground w-4 shrink-0 text-xs">{index + 1}</span>
                                                <span className="min-w-0 flex-1">
                                                    <span className={cn("block break-words", isCurrent && "font-medium")}>{item.title}</span>
                                                    <span className="text-muted-foreground block text-xs">
                                                        {item.title !== kindLabels[item.kind] && `${kindLabels[item.kind]} · `}
                                                        {fileCountText(item.fileCount)}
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
                                                </span>
                                                {note !== null && (
                                                    <span className="text-muted-foreground flex shrink-0 items-center gap-1 text-xs">
                                                        <SeverityIcon severity={top} />
                                                        <span aria-hidden>{count}</span>
                                                        <span className="sr-only">{note}</span>
                                                    </span>
                                                )}
                                            </button>
                                            {isCurrent && (
                                                <div className="space-y-2 px-2 ps-8 pb-2">
                                                    {item.explanation !== "" && <p className="text-sm break-words whitespace-pre-wrap">{item.explanation}</p>}
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        <Button className={TOUCH} onClick={action.run} type="button">
                                                            {action.label}
                                                        </Button>
                                                        {isRead(item) && item.id !== null && (
                                                            <Button
                                                                className={TOUCH}
                                                                onClick={() => {
                                                                    void saveMark(item.id as string, false);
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
                            <p className="text-muted-foreground flex items-center gap-1 px-2 text-xs pointer-coarse:hidden">
                                <Kbd>J</Kbd>
                                <Kbd>K</Kbd>
                                <span className="ps-1">{t`Next and previous step`}</span>
                            </p>
                        </div>
                    </nav>
                    <div className="min-w-0 space-y-6" ref={setColumn}>
                        {steps.map((item, index) => {
                            const note = standingText(index);
                            const action = actionOf(index);

                            return (
                                <section
                                    aria-labelledby={`guide-step-${String(index)}`}
                                    className="space-y-3"
                                    data-step-index={index}
                                    key={item.id ?? `extra-${String(index)}`}
                                    ref={sectionRef(index)}
                                >
                                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                                        <h3
                                            className="focus-visible:ring-ring scroll-mt-4 text-sm font-medium outline-none focus-visible:ring-2"
                                            id={`guide-step-${String(index)}`}
                                            ref={headingRef(index)}
                                            tabIndex={-1}
                                        >
                                            {index + 1}. {item.title}
                                        </h3>
                                        {isRead(item) && <span className="text-muted-foreground text-xs">{t`Read`}</span>}
                                        {note !== null && (
                                            <span className="text-muted-foreground inline-flex items-center gap-1 self-center text-xs">
                                                <SeverityIcon severity={standing(index).top} />
                                                {note}
                                            </span>
                                        )}
                                    </div>
                                    {item.explanation !== "" && <p className="text-sm break-words whitespace-pre-wrap lg:hidden">{item.explanation}</p>}
                                    {item.plan === undefined ? (
                                        withoutCode(index)
                                    ) : (
                                        <StepCode ctx={context} goTo={goTo} index={index} isMounted={isMounted(index)} step={item.plan} />
                                    )}
                                    <div className="lg:hidden">
                                        <Button className={TOUCH} onClick={action.run} type="button" variant="outline">
                                            {action.label}
                                        </Button>
                                    </div>
                                </section>
                            );
                        })}
                    </div>
                </div>
            </div>
        </PartOpensContext>
    );
};

export default GuideReader;
