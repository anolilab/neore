"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { MergeState } from "@neore/backend/source-control/types";
import { VERDICT_CAPABILITIES } from "@neore/client-runtime";
import { Button, buttonVariants } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import type { Icon } from "@phosphor-icons/react";
import {
    ArrowsClockwiseIcon,
    ArrowSquareOutIcon,
    CaretDownIcon,
    CaretRightIcon,
    CheckCircleIcon,
    CircleDashedIcon,
    ClockIcon,
    MinusCircleIcon,
    QuestionIcon,
    WarningCircleIcon,
    XCircleIcon,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useEffect, useId, useState } from "react";

import { prefillComposer } from "@/features/chat/thread/composer-prefill";
import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import { incompleteSources } from "../lib/findings";
import type { FixKind } from "../lib/fix-prompts";
import { buildFixPrompt, fixesFor, fixPromptLabel } from "../lib/fix-prompts";
import { safeExternalUrl } from "../lib/format";
import type { Held } from "../lib/held-state";
import { PartRoomContext } from "../lib/part-room";
import type { Standing } from "../lib/readiness";
import { baseStanding, checksStanding, reviewsStanding } from "../lib/readiness";
import type { DevelopTab } from "../lib/search";
import type { Action, RowKind, TurnRow } from "../lib/turn";
import { turnOf } from "../lib/turn";
import { useChecksSummary } from "../lib/use-checks-summary";
import type { PullRequestAddress } from "../lib/use-develop";
import { useBranchComparison, usePullRequestChecks, usePullRequestStatus } from "../lib/use-develop";
import { useFindings } from "../lib/use-findings";
import { useGuide } from "../lib/use-guide";
import { useMergeStatus } from "../lib/use-merge";
import { useRefreshReadiness } from "../lib/use-refresh-readiness";
import { useRequestWords } from "../lib/use-request-noun";
import { useReviewDraft, useReviewStanding } from "../lib/use-review";
import { useStartWork } from "../lib/use-start-work";
import ApproveAction from "./approve-action";
import MergePanel from "./merge-panel";
import ReviewPanel from "./review-panel";
import WorkOnPullRequest from "./work-on-pull-request";

const NONE: ReadonlyArray<string> = [];

/** The tabs a row or an action can lead to. */
export type TurnTab = DevelopTab;

const ICONS: Record<Standing, { className: string; icon: Icon }> = {
    attention: { className: "text-warning-foreground", icon: WarningCircleIcon },
    blocked: { className: "text-destructive", icon: XCircleIcon },
    loading: { className: "text-muted-foreground", icon: CircleDashedIcon },
    note: { className: "text-muted-foreground", icon: MinusCircleIcon },
    ready: { className: "text-success-foreground", icon: CheckCircleIcon },
    unread: { className: "text-muted-foreground", icon: QuestionIcon },
    waiting: { className: "text-warning-foreground", icon: ClockIcon },
};

const StandingIcon = ({ className, standing }: { className?: string; standing: Standing }) => {
    const { className: colour, icon: Icon } = ICONS[standing];

    return <Icon aria-hidden className={cn("size-4 shrink-0", colour, className)} />;
};

/**
 * The answer a host read holds, or that it has none: a refused read and a failed one look the same to a row. A read again that failed
 * keeps the earlier data, which answers for nothing any more.
 */
const readOf = <T extends { status: string }>(query: { data: T | undefined; isError: boolean; isPending: boolean }) => {
    return {
        answer: !query.isError && query.data?.status === "ok" ? (query.data as Extract<T, { status: "ok" }>) : undefined,
        loading: query.isPending && !query.isError,
    };
};

type PartName = "chats" | "merge" | "review";

/** The button of a part of the card. The parts' buttons stand in one row, and what they open under it. */
const PartToggle = ({ controls, label, onToggle, open }: { controls: string; label: string; onToggle: () => void; open: boolean }) => (
    <Button aria-controls={controls} aria-expanded={open} className="max-sm:h-11" onClick={onToggle} size="sm" variant="ghost">
        {open ? <CaretDownIcon aria-hidden /> : <CaretRightIcon aria-hidden />}
        {label}
    </Button>
);

/** What a part holds. It stays mounted while shut: what is typed or chosen in it is kept. */
const PartPanel = ({ children, id, onRoom, open }: { children: ReactNode; id: string; onRoom: () => void; open: boolean }) => (
    <PartRoomContext value={onRoom}>
        <div
            className="border-border/50 focus-visible:ring-ring border-t p-4 outline-none focus-visible:ring-2 focus-visible:ring-inset"
            hidden={!open}
            id={id}
            tabIndex={-1}
        >
            {children}
        </div>
    </PartRoomContext>
);

/** On a tab with work of its own the card is one line: this shows the rest of it. */
const DetailsToggle = ({ onToggle, open }: { onToggle: () => void; open: boolean }) => {
    const { t } = useLingui();

    return (
        <Button aria-expanded={open} className="max-sm:h-11" onClick={onToggle} size="sm" variant="ghost">
            {open ? t`Hide details` : t`Details`}
        </Button>
    );
};

/** A row that is in the way: a word, a text, and a quiet button to where it is handled. On a phone the whole row is that button. */
const Row = ({
    action,
    label,
    standing,
    text,
    word,
}: {
    action?: { label: string; onClick: () => void } | { href: string; label: string };
    label: string;
    standing: Standing;
    text: string;
    word: string;
}) => {
    const stretch = "after:absolute after:inset-0 sm:after:hidden";
    let button: ReactNode = null;

    if (action !== undefined && "href" in action) {
        button = (
            <a
                className={cn(buttonVariants({ size: "sm", variant: "ghost" }), "-me-2 ms-auto", stretch)}
                href={action.href}
                rel="noopener noreferrer"
                target="_blank"
            >
                <span className="max-sm:sr-only">{action.label}</span>
                <ArrowSquareOutIcon aria-hidden className="size-3" />
            </a>
        );
    } else if (action !== undefined) {
        button = (
            <Button className={cn("ms-auto -me-2", stretch)} onClick={action.onClick} size="sm" variant="ghost">
                <span className="max-sm:sr-only">{action.label}</span>
                <CaretRightIcon aria-hidden className="size-3.5 sm:hidden" />
            </Button>
        );
    }

    return (
        <li className="border-border/50 relative flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 border-t px-4 py-2 text-sm">
            <StandingIcon standing={standing} />
            <span className="min-w-24 font-medium sm:shrink-0">
                {label}
                {/* The text beside it says it to the eye. */}
                <span className="sr-only">: {word}</span>
            </span>
            <span className="text-muted-foreground min-w-40 flex-1 break-words">{text}</span>
            {button}
        </li>
    );
};

/**
 * The top of an open pull request: whose turn it is, the one thing to do next, and only what is in the way, each with a button to where
 * it is handled. Merging, the review being written and the chats working on it are parts of it that open and close; they stay mounted
 * while shut. For a closed or merged one there is no card, and only those parts (the merge is not among them).
 */
const TurnCard = ({
    address,
    asked = NONE,
    authorLogin,
    baseBranch,
    baseSha,
    capabilities,
    draft,
    headBranch,
    headSha,
    hostLabel,
    isCompact = false,
    mergeState,
    onEditReviewers,
    onOpenTab,
    pullUrl,
    requestNoun,
    reviewWanted = 0,
    stale,
    state,
    summary,
    unconfirmed,
}: {
    address: PullRequestAddress;
    /** The reviewers the host asked. */
    asked?: ReadonlyArray<string>;
    authorLogin: string;
    baseBranch: string;
    baseSha: string;
    capabilities: HostCapabilityReportInput;
    draft: boolean;
    headBranch: string;
    headSha: string;
    hostLabel: string;
    /** Another tab than the description is open: the card is one line, so that what the tab shows starts high up. */
    isCompact?: boolean;
    /** What the host said of merging on the pull request itself, for a host whose merge status is not offered here. */
    mergeState: MergeState | undefined;
    /** Opens the part of the header where reviewers are asked, and moves focus to it; `undefined` where the host cannot ask. */
    onEditReviewers?: () => void;
    /** Opens a tab of the page and takes the reader there; `undefined` for a tab the host does not offer. */
    onOpenTab: (tab: TurnTab) => (() => void) | undefined;
    pullUrl: string;
    requestNoun: string;
    /** Counts up each time something on the page asks for "Your review" to open (the last step of the guide). */
    reviewWanted?: number;
    /** Whether the page waits for the host to confirm the comparison: nothing merges meanwhile. A refresh alone does not change the rows. */
    stale: boolean;
    state: "closed" | "merged" | "open";
    /** The review summary being typed, held by the page. */
    summary: Held<string | null>;
    /** The host refused the last refresh of the page, or names no base commit: the rows may answer for another state than its own. */
    unconfirmed: boolean;
}) => {
    const { i18n, t } = useLingui();
    const author = useShownLogin()(authorLogin);
    const { requestNoun: promptNoun } = useRequestWords();
    const titleId = useId();
    const isOpen = state === "open";
    const hasChecks = isHostCapabilityAvailable(capabilities, "pullRequest.checks");
    const canMerge = isHostCapabilityAvailable(capabilities, "merge.now");
    const canAutoMerge = isHostCapabilityAvailable(capabilities, "merge.auto");
    const readsMergeStatus = canMerge || canAutoMerge;
    const readsReviews = isHostCapabilityAvailable(capabilities, "review.read");
    const hasGuide = isHostCapabilityAvailable(capabilities, "pullRequest.guide");
    const hasVerdicts = Object.values(VERDICT_CAPABILITIES).some((capability) => isHostCapabilityAvailable(capabilities, capability));
    const summarizeChecks = useChecksSummary(capabilities);
    const checks = readOf(usePullRequestChecks(address, headSha, hasChecks && isOpen));
    const reviews = readOf(useReviewStanding(address, headSha, readsReviews && isOpen));
    const reviewDraft = useReviewDraft(readsReviews && isOpen ? address : undefined);
    const offersFindings = hasGuide || readsReviews;
    const found = useFindings({ address, capabilities, enabled: offersFindings && isOpen, fallbackTitle: t`Comment` });
    const { isRefreshing, refresh } = useRefreshReadiness(address);
    const merge = useMergeStatus(address, { baseBranch, baseSha, headSha }, readsMergeStatus && isOpen);
    const comparison = readOf(useBranchComparison(address, { baseBranch, baseSha, headSha }));
    const mergeRead = merge.isPlaceholderData ? { answer: undefined, loading: true } : readOf(merge);
    const mergeAnswer = readsMergeStatus ? mergeRead.answer?.state : mergeState;
    const behindBy = comparison.answer?.behindBy;

    const checksRow = checksStanding(checks);
    const reviewsRow = reviewsStanding(reviews);
    const baseRow = baseStanding({ answer: mergeAnswer, loading: readsMergeStatus && mergeRead.loading }, { answer: behindBy, loading: comparison.loading });

    // Who the reader is decides whose turn it is. Not told (no read, or the host does not say): neutral sentences.
    const viewer = reviews.answer?.viewer ?? null;
    let role: "author" | "other" | "unknown" = "unknown";

    if (viewer !== null) {
        role = viewer.login.toLowerCase() === authorLogin.toLowerCase() ? "author" : "other";
    }

    const approved = viewer?.verdict === "approved";
    const wasAsked = viewer !== null && asked.some((login) => login.toLowerCase() === viewer.login.toLowerCase());
    const startsReview = role === "other" && !approved && !draft && isOpen;
    const guideRead = useGuide(address, headSha, hasGuide && startsReview);
    const guideNow = guideRead.data?.freshness === "current" && guideRead.data.guide.headSha === headSha && guideRead.data.guide.status === "ready";
    const stops = guideNow && guideRead.data !== null && guideRead.data !== undefined ? guideRead.data.guide.stops : [];
    const readStops = guideRead.data?.guide.readStops ?? NONE;
    const guideFacts =
        stops.length === 0
            ? null
            : {
                  next: stops.findIndex((stop) => !readStops.includes(stop.id)) + 1 || null,
                  read: stops.filter((stop) => readStops.includes(stop.id)).length,
                  steps: stops.length,
              };
    const started =
        reviewDraft.data !== undefined && reviewDraft.data !== null && (reviewDraft.data.comments.length > 0 || reviewDraft.data.body.trim() !== "");

    const [parts, setParts] = useState<Record<PartName, boolean>>({ chats: false, merge: false, review: false });
    const [want, setWant] = useState<{ part: PartName; token: number } | null>(null);
    const [slot, setSlot] = useState<HTMLElement | null>(null);
    const [showsDetails, setShowsDetails] = useState(false);
    const isWhole = !isCompact || showsDetails;

    // Something on the page asks for the review to open (the guide's last step): a press of the button does the same.
    useEffect(() => {
        if (reviewWanted === 0) {
            return;
        }

        setShowsDetails(true);
        setParts((current) => {
            return { ...current, review: true };
        });
        setWant((current) => {
            return { part: "review", token: (current?.token ?? 0) + 1 };
        });
    }, [reviewWanted]);

    const status = usePullRequestStatus(address, undefined, false);
    const work = useStartWork({ address, baseBranch, baseSha, headBranch, headSha, hostLabel, requestNoun, stale });

    // The first press opens the part; moving focus to it waits for it to be on screen.
    useEffect(() => {
        if (want === null) {
            return undefined;
        }

        const element = document.querySelector<HTMLElement>(`[id="${CSS.escape(titleId)}-${CSS.escape(want.part)}"]`);

        if (element === null) {
            return undefined;
        }

        const go = () => {
            element.scrollIntoView?.({ block: "start" });
            element.focus({ focusVisible: true, preventScroll: true } as FocusOptions);
        };

        go();

        if (document.activeElement !== element) {
            const frame = requestAnimationFrame(go);

            return () => cancelAnimationFrame(frame);
        }

        return undefined;
    }, [titleId, want]);

    const setPart = (part: PartName, open: boolean) =>
        setParts((current) => {
            return { ...current, [part]: open };
        });
    const openPart = (part: PartName) => {
        setPart(part, true);
        setWant((current) => {
            return { part, token: (current?.token ?? 0) + 1 };
        });
    };
    /** A panel has something to show while it is shut: its part opens, and the card around it. */
    const makeRoomFor = (part: PartName) => () => {
        setShowsDetails(true);
        setPart(part, true);
    };

    const fixWithAgent = async (kind: FixKind) => {
        await work.run(async (threadId) => {
            // Read again now: the prompt is built from what is in the way at this moment, not from a read minutes old.
            const fresh = await status.refetch();
            const problems = fresh.data;

            if (problems?.status === "ok" && problems.state === "open" && fixesFor(problems).includes(kind)) {
                prefillComposer(threadId, buildFixPrompt(kind, problems, i18n, promptNoun), fixPromptLabel(kind, problems, i18n));
            }
        });
    };

    const turn = turnOf({
        base: baseRow,
        can: {
            agent: isOpen && !stale && !draft,
            askForReview: onEditReviewers !== undefined && isHostCapabilityAvailable(capabilities, "reviewers.request"),
            merge: canMerge && !draft,
        },
        checks: hasChecks ? checksRow : undefined,
        draft,
        findings: offersFindings
            ? {
                  count: found.open.count,
                  mustFix: found.open.mustFix,
                  notRead: found.sources.store === "ready" && found.reading === null,
                  state: found.open.state,
              }
            : undefined,
        guide: guideFacts,
        hostHolds: mergeAnswer === "blocked",
        person: { approved, asked: wasAsked, hasReviewers: asked.length > 0, role },
        review: { draftHasComments: started || (summary[0] ?? "").trim() !== "" },
        reviews: readsReviews
            ? {
                  approvals: reviews.answer?.approvals ?? 0,
                  changesRequested: reviews.answer?.changesRequested ?? 0,
                  standing: reviewsRow,
              }
            : undefined,
        unconfirmed,
    });

    const checksText = (): string => {
        if (checksRow === "loading") {
            return t`Reading the checks…`;
        }

        // Checks the account may not see are counted but not listed: that is not "no checks".
        if (checks.answer === undefined || (checks.answer.rollup.state === "none" && !checks.answer.rollup.complete)) {
            return t`Could not read the checks.`;
        }

        if (checksRow === "note") {
            return t`No checks have run for this commit.`;
        }

        const { optional, summary: checkSummary } = summarizeChecks(checks.answer);

        return [checkSummary, optional].filter(Boolean).join(" · ");
    };

    const reviewsText = (): string => {
        if (reviewsRow === "loading") {
            return t`Reading the reviews…`;
        }

        if (reviews.answer === undefined) {
            return t`Could not read the reviews.`;
        }

        const { approvals, changesRequested, complete, earlierApprovals, undatedApprovals } = reviews.answer;

        return [
            changesRequested > 0
                ? t({ message: plural(changesRequested, { one: "# reviewer asks for changes.", other: "# reviewers ask for changes." }) })
                : "",
            approvals > 0 ? t({ message: plural(approvals, { one: "# approval.", other: "# approvals." }) }) : "",
            earlierApprovals > 0
                ? t({ message: plural(earlierApprovals, { one: "# approval on an earlier commit.", other: "# approvals on an earlier commit." }) })
                : "",
            undatedApprovals > 0
                ? t({
                      message: plural(undatedApprovals, {
                          one: "# approval, but for which commit is not known.",
                          other: "# approvals, but for which commit is not known.",
                      }),
                  })
                : "",
            changesRequested === 0 && approvals === 0 && earlierApprovals === 0 && undatedApprovals === 0 && complete ? t`No one has approved this yet.` : "",
            complete ? "" : t`Earlier reviews could not all be read.`,
        ]
            .filter(Boolean)
            .join(" ");
    };

    const baseText = (): string => {
        if (baseRow === "loading") {
            return t`Comparing with ${baseBranch}…`;
        }

        if (mergeAnswer === undefined) {
            return t`Could not read whether this merges cleanly into ${baseBranch}.`;
        }

        if (mergeAnswer === "conflicting") {
            return t`Conflicts with ${baseBranch}.`;
        }

        if (mergeAnswer === "unknown" || mergeAnswer === "draft") {
            return t`${hostLabel} does not say yet whether this merges cleanly into ${baseBranch}.`;
        }

        if (behindBy !== undefined && behindBy > 0) {
            return t`No conflicts, ${plural(behindBy, { one: "# commit", other: "# commits" })} behind ${baseBranch}.`;
        }

        if (mergeAnswer === "behind") {
            return t`No conflicts, but behind ${baseBranch}.`;
        }

        return behindBy === undefined
            ? t`No conflicts. Could not read how far this is behind ${baseBranch}.`
            : t`No conflicts, and up to date with ${baseBranch}.`;
    };

    const sayOpen = (open: string, mustFix: number): string => {
        if (mustFix > 0) {
            return t`${open}, ${plural(mustFix, { one: "# of them must be fixed.", other: "# of them must be fixed." })}`;
        }

        return `${open}.`;
    };

    const findingsText = (): string => {
        const { count, mustFix, state: openState } = found.open;
        const sourceNames = { discussions: t`the comments on the whole change`, store: t`Neore's findings`, threads: t`the review threads` };
        const failed = incompleteSources(found.sources).map((name) => {
            if (found.sources[name] === "failed") {
                return t`Could not read ${sourceNames[name]}.`;
            }

            return t`Only the first of ${sourceNames[name]} were read.`;
        });

        if (openState === "loading") {
            return t`Reading the findings…`;
        }

        if (openState === "unknown") {
            return failed.join(" ");
        }

        const notRead = found.sources.store === "ready" && found.reading === null;
        let say = notRead ? t`Neore has not read this ${requestNoun} yet. No comments are open.` : t`No findings are open.`;

        if (count > 0) {
            let open = t({ message: plural(count, { one: "# is open", other: "# are open" }) });

            if (openState === "at_least") {
                open = t({ message: plural(count, { one: "At least # is open", other: "At least # are open" }) });
            }

            say = sayOpen(open, mustFix);
        }

        return [say, ...failed].join(" ");
    };

    const texts: Record<RowKind, string> = {
        base: baseText(),
        checks: checksText(),
        findings: findingsText(),
        page: t`What you see may be out of date.`,
        reviews: reviewsText(),
    };
    const labels: Record<RowKind, string> = {
        base: t`Base branch`,
        checks: t`Checks`,
        findings: t`Findings`,
        page: t`This page`,
        reviews: t`Reviews`,
    };
    const words: Record<Standing, string> = {
        attention: t`Worth a look`,
        blocked: t`In the way`,
        loading: t`Reading`,
        note: t`Note`,
        ready: t`Fine`,
        unread: t`Not known`,
        waiting: t`Waiting`,
    };
    const tabActions: Partial<Record<RowKind, { label: string; tab: TurnTab }>> = {
        checks: { label: t`Open checks`, tab: "checks" },
        findings: { label: t`Open findings`, tab: "findings" },
        reviews: { label: t`Open review`, tab: "files" },
    };
    const href = safeExternalUrl(pullUrl);

    const rowAction = (row: TurnRow) => {
        if (row.kind === "base") {
            return href !== undefined && row.standing !== "ready" && row.standing !== "loading"
                ? { href, label: row.standing === "blocked" ? t`Resolve on ${hostLabel}` : t`Open on ${hostLabel}` }
                : undefined;
        }

        const lead = tabActions[row.kind];
        const open = lead === undefined ? undefined : onOpenTab(lead.tab);

        return lead !== undefined && open !== undefined ? { label: lead.label, onClick: open } : undefined;
    };

    const list = (items: ReadonlyArray<string>) => new Intl.ListFormat(i18n.locale, { style: "long", type: "conjunction" }).format(items);
    const partNames: Record<RowKind, string> = {
        base: t`the comparison with ${baseBranch}`,
        checks: t`the checks`,
        findings: t`the findings`,
        page: t`the latest state of this ${requestNoun}`,
        reviews: t`the reviews`,
    };
    const finePhrases = turn.fine.map((kind) => texts[kind]);
    const { headline } = turn;
    const forAuthor = turn.rows.every((row) => row.owner === "author" || row.standing === "unread");
    let standing: Standing = "ready";
    let say = "";
    let why: string[] = [];

    switch (headline.kind) {
        case "clear": {
            say = t`Nothing is in the way`;
            why = [...finePhrases, ...turn.notes.map((kind) => texts[kind])];

            break;
        }
        case "draft": {
            standing = "note";
            say = t`This ${requestNoun} is still a draft`;
            why = [t`It cannot be merged while it is a draft.`];

            break;
        }
        case "in_the_way": {
            standing = turn.rows.some((row) => row.standing === "blocked") ? "blocked" : "attention";
            say = t({ message: plural(headline.count, { one: "# thing is in the way", other: "# things are in the way" }) });
            why = [
                ...(role === "other" && forAuthor ? [t`${author} has to act on these.`] : []),
                ...(turn.rows.some((row) => row.standing === "unread")
                    ? [t`Could not read ${list(turn.rows.filter((row) => row.standing === "unread").map((row) => partNames[row.kind]))}.`]
                    : []),
            ];

            break;
        }
        case "loading": {
            standing = "loading";
            say = t`Reading the checks and reviews…`;

            break;
        }
        case "unknown": {
            standing = "unread";
            say = t`Not known whether this can merge`;
            why = [t`Could not read ${list(headline.parts.map((kind) => partNames[kind]))}, so it is not known that all is fine.`];

            break;
        }
        case "waiting": {
            standing = "waiting";

            const who = { checks: t`the checks to finish`, host: t`${hostLabel}'s rules`, reviewers: t`a review` };

            say = t`Waiting for ${list(headline.on.map((name) => who[name]))}`;
            why = headline.on.includes("host") ? [t`${hostLabel} has rules this ${requestNoun} does not meet yet.`] : [];

            break;
        }
        case "your_review": {
            standing = "waiting";
            say = headline.asked ? t`${author} waits for your review` : t`You have not reviewed this version yet`;

            const { others } = turn;

            why = [
                ...(guideFacts !== null && guideFacts.read !== null
                    ? [t`You have read ${guideFacts.read} of ${plural(guideFacts.steps, { one: "# step", other: "# steps" })}.`]
                    : []),
                ...(others === null
                    ? []
                    : [
                          others.allAuthor
                              ? t`${plural(others.count, { one: "# other thing is in the way", other: "# other things are in the way" })}, for ${author}.`
                              : t`${plural(others.count, { one: "# other thing is in the way", other: "# other things are in the way" })}.`,
                      ]),
            ];

            break;
        }
        default: {
            break;
        }
    }

    const reviewOpen = parts.review;
    const primary = reviewOpen ? "outline" : "default";
    const actionLabels: Record<Action["kind"], string> = {
        ask_review: t`Ask for a review`,
        finish_review: t`Finish my review`,
        fix_checks: t`Fix the failing checks with an agent`,
        guide_step: "",
        merge: "",
        merge_when_ready: "",
        open_checks: t`Open checks`,
        open_findings: t`Open findings`,
        open_review: t`Open review`,
        read_again: t`Read them again`,
        read_files: t`Read the files`,
        read_guide: t`Read the guide`,
        resolve_conflicts: t`Resolve the conflicts with an agent`,
    };
    const handler = (action: Action): (() => void) | undefined => {
        switch (action.kind) {
            case "ask_review": {
                return onEditReviewers;
            }
            case "finish_review": {
                return () => openPart("review");
            }
            case "fix_checks": {
                return () => {
                    fixWithAgent("checks");
                };
            }
            case "guide_step":
            case "read_guide": {
                return onOpenTab("guide");
            }
            case "merge":
            case "merge_when_ready": {
                return undefined;
            }
            case "open_checks": {
                return onOpenTab("checks");
            }
            case "open_findings": {
                return onOpenTab("findings");
            }
            case "open_review":
            case "read_files": {
                return onOpenTab("files");
            }
            case "read_again": {
                return refresh;
            }
            case "resolve_conflicts": {
                return () => {
                    fixWithAgent("conflicts");
                };
            }
            default: {
                return undefined;
            }
        }
    };
    const { action } = turn;
    const onAction = action === null ? undefined : handler(action);
    let actionLabel = "";

    if (action?.kind === "guide_step") {
        actionLabel = action.step === 1 ? t`Start with step 1` : t`Go on with step ${action.step}`;
    } else if (action !== null) {
        actionLabel = actionLabels[action.kind];
    }

    const busyWithAgent = work.isPending;
    const mergeAction = action?.kind === "merge" || action?.kind === "merge_when_ready" ? action.kind : null;

    const partIds: Record<PartName, string> = { chats: `${titleId}-chats`, merge: `${titleId}-merge`, review: `${titleId}-review` };
    const offered: { label: string; part: PartName }[] = [
        ...(isOpen && !draft && readsMergeStatus ? [{ label: t`Merge options`, part: "merge" as const }] : []),
        ...(hasVerdicts ? [{ label: t`Your review`, part: "review" as const }] : []),
        { label: t`Chats working on this`, part: "chats" },
    ];
    const has = (part: PartName): boolean => offered.some((entry) => entry.part === part);

    const partsView = (
        <>
            <div className="border-border/50 flex flex-wrap gap-1 border-t px-2 py-1.5 first:border-t-0" hidden={!isWhole}>
                {offered.map(({ label, part }) => (
                    <PartToggle controls={partIds[part]} key={part} label={label} onToggle={() => setPart(part, parts[part] === false)} open={parts[part]} />
                ))}
            </div>
            <div hidden={!isWhole}>
                {has("merge") && (
                    <PartPanel id={partIds.merge} onRoom={makeRoomFor("merge")} open={parts.merge}>
                        <MergePanel
                            actionSlot={slot}
                            address={address}
                            baseBranch={baseBranch}
                            baseSha={baseSha}
                            capabilities={capabilities}
                            headBranch={headBranch}
                            headSha={headSha}
                            hostLabel={hostLabel}
                            primary={reviewOpen ? null : mergeAction}
                            requestNoun={requestNoun}
                            // A refresh of the header is under way (the Files tab saw another comparison, say): what it would merge is not confirmed yet.
                            stale={stale}
                        />
                    </PartPanel>
                )}
                {has("review") && (
                    <PartPanel id={partIds.review} onRoom={makeRoomFor("review")} open={parts.review}>
                        <ReviewPanel
                            address={address}
                            baseBranch={baseBranch}
                            baseSha={baseSha}
                            capabilities={capabilities}
                            headSha={headSha}
                            hostLabel={hostLabel}
                            requestNoun={requestNoun}
                            stale={stale}
                            summary={summary}
                        />
                    </PartPanel>
                )}
                <PartPanel id={partIds.chats} onRoom={makeRoomFor("chats")} open={parts.chats}>
                    <WorkOnPullRequest
                        address={address}
                        baseBranch={baseBranch}
                        baseSha={baseSha}
                        canStart={isOpen}
                        headBranch={headBranch}
                        headSha={headSha}
                        hostLabel={hostLabel}
                        requestNoun={requestNoun}
                        // The branches it records come from this page: they wait for a comparison the host has just confirmed, as a merge does.
                        stale={stale}
                    />
                </PartPanel>
            </div>
        </>
    );

    if (!isOpen) {
        return (
            <section className="surface-raised overflow-hidden rounded-xl">
                {isCompact && (
                    <div className="flex justify-end px-2 py-1.5">
                        <DetailsToggle onToggle={() => setShowsDetails(!showsDetails)} open={showsDetails} />
                    </div>
                )}
                {partsView}
            </section>
        );
    }

    return (
        <section aria-labelledby={titleId} className="surface-raised overflow-hidden rounded-xl">
            <div className={cn("flex gap-2.5", isWhole ? "p-4" : "items-center px-4 py-2")}>
                <StandingIcon className={cn(isWhole && "mt-1")} standing={standing} />
                <div className={cn("min-w-0 flex-1", isWhole && "space-y-3")}>
                    <div aria-live="polite" className="space-y-1" role="status">
                        <h3 className={cn("font-semibold break-words", isWhole ? "text-base" : "text-sm")} id={titleId}>
                            {say}
                        </h3>
                        {isWhole && why.length > 0 && <p className="text-muted-foreground max-w-prose text-sm">{why.join(" ")}</p>}
                    </div>
                    {headline.kind !== "loading" && (
                        // Hidden, not gone: an approval on its way keeps its answer.
                        <div className="flex flex-wrap items-center gap-2" hidden={!isWhole}>
                            {action !== null && onAction !== undefined && (
                                <Button
                                    aria-busy={busyWithAgent || undefined}
                                    disabled={busyWithAgent || (action.kind === "read_again" && isRefreshing)}
                                    focusableWhenDisabled
                                    onClick={onAction}
                                    variant={primary}
                                >
                                    {actionLabel}
                                </Button>
                            )}
                            {turn.quiet === "finish_review" && (
                                <Button onClick={() => openPart("review")} variant="outline">
                                    {t`Finish my review`}
                                </Button>
                            )}
                            {startsReview && (
                                <ApproveAction
                                    address={address}
                                    authorLogin={authorLogin}
                                    baseBranch={baseBranch}
                                    baseSha={baseSha}
                                    capabilities={capabilities}
                                    className="justify-start"
                                    hasTypedSummary={(summary[0] ?? "").trim() !== ""}
                                    headSha={headSha}
                                    hostLabel={hostLabel}
                                    // Another version of the change is another approval to confirm.
                                    key={`${headSha}|${baseBranch}|${baseSha}`}
                                    stale={stale}
                                />
                            )}
                            {/* Only when merging is the next thing: otherwise its buttons stand in the merge options below. */}
                            {mergeAction !== null && <div className="contents" ref={setSlot} />}
                        </div>
                    )}
                    {work.error !== null && (
                        <p className="text-destructive text-sm" role="alert">
                            {work.error}
                        </p>
                    )}
                </div>
                {isCompact && <DetailsToggle onToggle={() => setShowsDetails(!showsDetails)} open={showsDetails} />}
                <Button
                    aria-label={t`Refresh`}
                    className="pointer-coarse:size-11"
                    disabled={isRefreshing}
                    focusableWhenDisabled
                    onClick={refresh}
                    size="icon-sm"
                    variant="ghost"
                >
                    <ArrowsClockwiseIcon aria-hidden />
                </Button>
            </div>
            {isWhole && headline.kind !== "clear" && headline.kind !== "loading" && (
                <ul aria-labelledby={titleId}>
                    {turn.rows.map((row) => (
                        <Row
                            action={rowAction(row)}
                            key={row.kind}
                            label={labels[row.kind]}
                            standing={row.standing}
                            text={texts[row.kind]}
                            word={words[row.standing]}
                        />
                    ))}
                    {turn.notes.map((kind) => (
                        <li className="border-border/50 text-muted-foreground flex items-center gap-3 border-t px-4 py-2 text-sm" key={kind}>
                            <StandingIcon standing="note" />
                            <span className="break-words">{texts[kind]}</span>
                        </li>
                    ))}
                    {finePhrases.length > 0 && (
                        <li className="border-border/50 text-muted-foreground flex items-center gap-3 border-t px-4 py-2 text-sm">
                            <StandingIcon standing="ready" />
                            <span className="break-words">
                                <span className="sr-only">{t`Fine:`} </span>
                                {finePhrases.join(" ")}
                            </span>
                        </li>
                    )}
                </ul>
            )}
            {partsView}
        </section>
    );
};

export default TurnCard;
