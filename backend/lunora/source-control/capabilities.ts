/**
 * What a Git host's driver can do, declared in code and read with the same rules
 * as the runner capabilities (`@neore/ai/capabilities`): a member a driver did
 * not declare reads as `unknown`, and `unknown` is unsupported. UI code asks
 * `hostCapabilityOf`, never the host's name.
 */
import type { Capability } from "@neore/ai/capabilities";
import { capabilityIn, isAvailable } from "@neore/ai/capabilities";

export type HostCapabilityGroups = {
    checks?: {
        /** Lists the runs the host holds back (a fork's first change) and lets one start. */
        approveRuns?: Capability;
        /** Which checks the base branch's rules require, so an optional failure is not red. */
        requiredState?: Capability;
        /** Re-run one check or job on its own, not the whole workflow. */
        rerun?: Capability;
    };
    freshness?: {
        /** A list read again with the validator of the last read costs nothing when nothing changed. */
        conditionalPolling?: Capability;
        /** The host can tell us a repository changed (a webhook the user installs); it only ever marks it dirty. */
        webhooks?: Capability;
    };
    inbox?: {
        drafts?: Capability;
        mine?: Capability;
        needsMyReview?: Capability;
        readyToMerge?: Capability;
        /** Reads, for the pull requests of a list, what the review queue orders by: when the person was asked, the checks, the decision, their own verdict. */
        reasons?: Capability;
    };
    issues?: {
        /** Lists a repository's issues with filters, and reads one with its comments. */
        read?: Capability;
    };
    labels?: {
        /** Adds and takes away labels of a pull request. */
        edit?: Capability;
    };
    merge?: {
        /** Merge once the host's rules are met. */
        auto?: Capability;
        /** Deletes the source branch with the merge. Whether one pull request's branch may go is in its merge status. */
        deleteSourceBranch?: Capability;
        now?: Capability;
        /** Takes the title and text of the commit a squash makes. */
        squashMessage?: Capability;
        /** Merges a pull request of a stack together with every open one below it, as the person confirmed them. */
        stack?: Capability;
    };
    pullRequest?: {
        checks?: Capability;
        commits?: Capability;
        /** Reads the comments on the pull request as a whole, and adds one. */
        conversation?: Capability;
        /** Opens a pull request from a pushed branch: the one write a coding agent asks a host for. */
        create?: Capability;
        description?: Capability;
        diff?: Capability;
        /** Changes the title and description. */
        edit?: Capability;
        files?: Capability;
        /** Reads the text of one changed file at the head, for the lines around its changes. */
        fileText?: Capability;
        /** An AI guide that walks the change in reading order. */
        guide?: Capability;
        /** Lets maintainers push to the branch of a pull request from another repository. */
        maintainerEdits?: Capability;
        /** Reads the images and videos uploaded with a description or comment. */
        media?: Capability;
        /** Opens a pull request that reverts a merged one. */
        revert?: Capability;
    };
    repository?: {
        /** Lists a folder and reads a file at a commit. */
        readFiles?: Capability;
    };
    review?: {
        batchedSubmit?: Capability;
        /** Rewrites the user's own comments. */
        editComments?: Capability;
        lineComments?: Capability;
        /** Takes a line comment on several lines: of one side, and shown together in one hunk. */
        rangeComments?: Capability;
        /** Reads the reviewers' verdicts and the review threads, whether or not the user can answer them here. */
        read?: Capability;
        replies?: Capability;
        /** Comments on the pull request as a whole can be settled like the threads on its lines; one left open is a review finding. */
        resolveDiscussions?: Capability;
        resolveThreads?: Capability;
        verdictApprove?: Capability;
        verdictComment?: Capability;
        verdictRequestChanges?: Capability;
        /** Marks for the files a reviewer has viewed. `synthetic`: Neore keeps them, so the host's own page does not show them. */
        viewedMarks?: Capability;
    };
    reviewers?: {
        /** Takes back a request for a review. */
        remove?: Capability;
        /** Adds reviewers by login; the ones already requested stay. */
        request?: Capability;
    };
};

export interface HostCapabilityReport {
    groups: HostCapabilityGroups;
    /** `0` on a static declaration: it was never reported by the host. */
    reportedAt: number;
    version: 1;
}

/** `"inbox.mine"`: every member of the groups above. */
export type HostCapabilityKey = {
    [G in keyof HostCapabilityGroups & string]: `${G}.${keyof NonNullable<HostCapabilityGroups[G]> & string}`;
}[keyof HostCapabilityGroups & string];

/** The wire shape: loosely keyed, so a report stored before a member existed still reads. */
export interface HostCapabilityReportInput {
    groups?: { [group: string]: { [member: string]: Capability } | undefined };
}

export const hostCapabilityOf = (report: HostCapabilityReportInput | null | undefined, key: HostCapabilityKey): Capability => capabilityIn(report?.groups, key);

/** Whether viewed marks are kept in Neore and not on the host: the page says which, since the host's own page then shows none of them. */
export const areViewedMarksKeptHere = (report: HostCapabilityReportInput | null | undefined): boolean => {
    const marks = hostCapabilityOf(report, "review.viewedMarks");

    return marks.supported && marks.degradation === "synthetic";
};

export const isHostCapabilityAvailable = (report: HostCapabilityReportInput | null | undefined, key: HostCapabilityKey): boolean =>
    isAvailable(hostCapabilityOf(report, key));
