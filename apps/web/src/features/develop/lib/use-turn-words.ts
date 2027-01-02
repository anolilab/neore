import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { MergeState } from "@neore/backend/source-control/types";

import type { OpenCount, Reading, Sources } from "./findings";
import { incompleteSources } from "./findings";
import type { Standing } from "./readiness";
import { readingCoverageOf } from "./reading-coverage";
import type { DevelopTab } from "./search";
import type { Action, RowKind, Turn, TurnRow } from "./turn";
import type { useChecksSummary } from "./use-checks-summary";

/** What the words of the turn card are made from: the turn, and the answers its rows were read from. */
export interface TurnWordsInput {
    author: string;
    base: { answer: MergeState | undefined; behindBy: number | undefined; standing: Standing };
    baseBranch: string;
    checks: { answer: Parameters<ReturnType<typeof useChecksSummary>>[0] | undefined; standing: Standing };
    findings: { open: OpenCount; reading: Reading | null; sources: Sources };
    guide: { read: number; steps: number } | null;
    headSha: string;
    hostLabel: string;
    requestNoun: string;
    reviews: {
        answer: { approvals: number; changesRequested: number; complete: boolean; earlierApprovals: number; undatedApprovals: number } | undefined;
        standing: Standing;
    };
    role: "author" | "other" | "unknown";
    summarizeChecks: ReturnType<typeof useChecksSummary>;
    turn: Turn;
}

/** The button of a row: to a tab, or (`tab` is `null`) to the host's own page. */
export interface RowButton {
    label: string;
    tab: DevelopTab | null;
}

/**
 * Every word the turn card says: the headline and what stands under it, the text, the label and the button of each row, and the label of
 * the next action. Each is a whole sentence, so that a translator can order it as the language wants; a list of what could not be read
 * comes after a colon.
 */
export const useTurnWords = (input: TurnWordsInput) => {
    const { author, base, baseBranch, checks, findings, guide, headSha, hostLabel, requestNoun, reviews, role, summarizeChecks, turn } = input;
    const { i18n, t } = useLingui();
    const list = (items: ReadonlyArray<string>) => new Intl.ListFormat(i18n.locale, { style: "long", type: "conjunction" }).format(items);

    const checksText = (): string => {
        if (checks.standing === "loading") {
            return t`Reading the checks…`;
        }

        // Checks the account may not see are counted but not listed: that is not "no checks".
        if (checks.answer === undefined || (checks.answer.rollup.state === "none" && !checks.answer.rollup.complete)) {
            return t`Could not read the checks.`;
        }

        if (checks.standing === "note") {
            return t`No checks have run for this commit.`;
        }

        const { optional, summary } = summarizeChecks(checks.answer);

        return [summary, optional].filter(Boolean).join(" · ");
    };

    const reviewsText = (): string => {
        if (reviews.standing === "loading") {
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
        if (base.standing === "loading") {
            return t`Comparing with ${baseBranch}…`;
        }

        if (base.answer === undefined) {
            return t`Could not read whether this merges cleanly into ${baseBranch}.`;
        }

        if (base.answer === "conflicting") {
            return t`Conflicts with ${baseBranch}.`;
        }

        if (base.answer === "unknown" || base.answer === "draft") {
            return t`${hostLabel} does not say yet whether this merges cleanly into ${baseBranch}.`;
        }

        if (base.behindBy !== undefined && base.behindBy > 0) {
            return t`No conflicts, ${plural(base.behindBy, { one: "# commit", other: "# commits" })} behind ${baseBranch}.`;
        }

        if (base.answer === "behind") {
            return t`No conflicts, but behind ${baseBranch}.`;
        }

        return base.behindBy === undefined
            ? t`No conflicts. Could not read how far this is behind ${baseBranch}.`
            : t`No conflicts, and up to date with ${baseBranch}.`;
    };

    /** What is open, as sentences of their own: how many, and how many of them must be fixed. */
    const openText = (): string => {
        const { count, mustFix, state } = findings.open;
        let open = t({ message: plural(count, { one: "# is open.", other: "# are open." }) });

        if (state === "at_least") {
            open = t({ message: plural(count, { one: "At least # is open.", other: "At least # are open." }) });
        }

        return mustFix > 0 ? `${open} ${t({ message: plural(mustFix, { one: "# of them must be fixed.", other: "# of them must be fixed." }) })}` : open;
    };

    /** Nothing is open: what that is worth depends on how much of this commit Neore has read. */
    const nothingOpenText = (): string => {
        const coverage = readingCoverageOf(findings.reading, headSha);

        switch (coverage.kind) {
            case "computer": {
                return t`No findings are open. Which files were read is not known.`;
            }
            case "earlier": {
                return t`No findings are open, but Neore read an earlier commit, not this one.`;
            }
            case "none": {
                return findings.sources.store === "ready" ? t`Neore has not read this ${requestNoun} yet. No comments are open.` : t`No findings are open.`;
            }
            case "partial": {
                const { considered, read } = coverage;

                return t({
                    message: plural(considered, {
                        one: `No findings are open in the ${read} of # file that was read.`,
                        other: `No findings are open in the ${read} of # files that were read.`,
                    }),
                });
            }
            default: {
                return t`No findings are open.`;
            }
        }
    };

    const findingsText = (): string => {
        const { count, state } = findings.open;

        if (state === "loading") {
            return t`Reading the findings…`;
        }

        const sourceWords = {
            discussions: {
                failed: t`Could not read the comments on the whole change.`,
                partial: t`Only the first of the comments on the whole change were read.`,
            },
            store: { failed: t`Could not read Neore's findings.`, partial: t`Only the first of Neore's findings were read.` },
            threads: { failed: t`Could not read the review threads.`, partial: t`Only the first of the review threads were read.` },
        };
        const failed = incompleteSources(findings.sources).map((name) =>
            findings.sources[name] === "failed" ? sourceWords[name].failed : sourceWords[name].partial,
        );

        if (state === "unknown") {
            return failed.join(" ");
        }

        return [count > 0 ? openText() : nothingOpenText(), ...failed].join(" ");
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
    const standingWords: Record<Standing, string> = {
        attention: t`Worth a look`,
        blocked: t`In the way`,
        loading: t`Reading`,
        note: t`Note`,
        ready: t`Fine`,
        unread: t`Not known`,
        waiting: t`Waiting`,
    };
    // What a row leads to: where it is handled. The base branch has no tab, and leads to the host.
    const rowButtons: Partial<Record<RowKind, RowButton>> = {
        checks: { label: t`Open checks`, tab: "checks" },
        findings: { label: t`Open findings`, tab: "findings" },
        reviews: { label: t`Open review`, tab: "files" },
    };
    const rowButton = (row: TurnRow): RowButton | undefined => {
        if (row.kind === "base") {
            if (row.standing === "ready" || row.standing === "loading") {
                return undefined;
            }

            return { label: row.standing === "blocked" ? t`Resolve on ${hostLabel}` : t`Open on ${hostLabel}`, tab: null };
        }

        return rowButtons[row.kind];
    };

    const partNames: Record<RowKind, string> = {
        base: t`the comparison with ${baseBranch}`,
        checks: t`the checks`,
        findings: t`the findings`,
        page: t`the latest state of this ${requestNoun}`,
        reviews: t`the reviews`,
    };
    const { headline } = turn;
    // What is in the way (not what is only worth a look, or not known) is the author's, all of it.
    const forAuthor = turn.rows.filter((row) => row.standing === "blocked" || row.standing === "waiting").every((row) => row.owner === "author");
    const unreadRows = turn.rows.filter((row) => row.standing === "unread");
    let standing: Standing = "ready";
    let say = "";
    let why: string[] = [];

    switch (headline.kind) {
        case "changes_asked": {
            standing = "waiting";
            say = t`You asked for changes`;
            why = [t`It is ${author}'s turn.`];

            break;
        }
        case "clear": {
            say = t`Nothing is in the way`;
            why = [...turn.fine.map((kind) => texts[kind]), ...turn.notes.map((kind) => texts[kind])];

            break;
        }
        case "draft": {
            standing = "note";
            say = t`This ${requestNoun} is still a draft`;
            why = [t`It cannot be merged while it is a draft.`];

            break;
        }
        case "in_the_way": {
            standing = turn.rows.some((row) => row.standing === "blocked") ? "blocked" : "waiting";
            say = t({ message: plural(headline.count, { one: "# thing is in the way", other: "# things are in the way" }) });
            why = [
                ...(role === "other" && forAuthor ? [t`${author} has to act on these.`] : []),
                ...(unreadRows.length > 0 ? [t`Could not be read: ${list(unreadRows.map((row) => partNames[row.kind]))}.`] : []),
            ];

            break;
        }
        case "loading": {
            standing = "loading";
            say = t`Reading what holds this ${requestNoun}…`;

            break;
        }
        case "unknown": {
            standing = "unread";
            say = t`Not known whether this can merge`;
            why = [t`Could not be read: ${list(headline.parts.map((kind) => partNames[kind]))}.`, t`So it is not known that all is fine.`];

            break;
        }
        case "waiting": {
            standing = "waiting";

            if (headline.on.length === 2) {
                say = t`Waiting for the checks to finish and for ${hostLabel}'s rules`;
            } else {
                say = headline.on[0] === "checks" ? t`Waiting for the checks to finish` : t`Waiting for ${hostLabel}'s rules`;
            }

            why = [
                ...(headline.on.includes("host") ? [t`${hostLabel} has rules this ${requestNoun} does not meet yet.`] : []),
                ...(headline.unapproved ? [t`Nobody has approved it yet.`] : []),
            ];

            break;
        }
        case "worth_a_look": {
            standing = "attention";
            say = t({ message: plural(headline.count, { one: "# thing is worth a look", other: "# things are worth a look" }) });

            break;
        }
        case "your_review": {
            standing = "waiting";

            const sayOf = {
                earlier_approval: t`You approved an earlier version, not this one`,
                earlier_changes_requested: t`New commits since you asked for changes`,
                none: headline.asked ? t`${author} waits for your review` : t`You have not reviewed this version yet`,
                unknown: t`Not known whether you reviewed this version`,
            };
            const { others } = turn;

            say = sayOf[headline.verdict];
            why = [
                ...(guide === null ? [] : [t`You have read ${guide.read} of ${plural(guide.steps, { one: "# step", other: "# steps" })}.`]),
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

    const actionLabels: Record<Exclude<Action["kind"], "guide_step" | "merge" | "merge_when_ready">, string> = {
        ask_review: t`Ask for a review`,
        finish_review: t`Finish my review`,
        fix_checks: t`Fix the failing checks with an agent`,
        open_checks: t`Open checks`,
        open_findings: t`Open findings`,
        open_review: t`Open review`,
        read_again: t`Read them again`,
        read_files: t`Read the files`,
        resolve_conflicts: t`Resolve the conflicts with an agent`,
    };
    const actionLabel = (action: Action | null): string => {
        if (action === null || action.kind === "merge" || action.kind === "merge_when_ready") {
            return "";
        }

        if (action.kind === "guide_step") {
            return action.step === 1 ? t`Start with step 1` : t`Go on with step ${action.step}`;
        }

        return actionLabels[action.kind];
    };

    return {
        actionLabel,
        headline: { say, standing, why },
        labels,
        rowButton,
        standingWords,
        texts,
    };
};
