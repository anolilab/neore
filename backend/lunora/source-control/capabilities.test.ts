import { describe, expect, it } from "vitest";

import type { HostCapabilityKey, HostCapabilityReportInput } from "./capabilities";
import { areViewedMarksKeptHere, hostCapabilityOf, isHostCapabilityAvailable } from "./capabilities";
import { GITHUB_CAPABILITIES } from "./drivers/github";
import { GITLAB_CAPABILITIES } from "./drivers/gitlab";

/** `Record<HostCapabilityKey, …>` makes this exhaustive: a member added to the type fails the type check here. */
const KEYS: Record<HostCapabilityKey, true> = {
    "checks.approveRuns": true,
    "checks.requiredState": true,
    "checks.rerun": true,
    "freshness.conditionalPolling": true,
    "freshness.webhooks": true,
    "inbox.drafts": true,
    "inbox.mine": true,
    "inbox.needsMyReview": true,
    "inbox.readyToMerge": true,
    "inbox.reasons": true,
    "issues.read": true,
    "labels.edit": true,
    "merge.auto": true,
    "merge.deleteSourceBranch": true,
    "merge.now": true,
    "merge.squashMessage": true,
    "merge.stack": true,
    "pullRequest.checks": true,
    "pullRequest.commits": true,
    "pullRequest.conversation": true,
    "pullRequest.create": true,
    "pullRequest.description": true,
    "pullRequest.diff": true,
    "pullRequest.edit": true,
    "pullRequest.files": true,
    "pullRequest.fileText": true,
    "pullRequest.guide": true,
    "pullRequest.maintainerEdits": true,
    "pullRequest.media": true,
    "pullRequest.revert": true,
    "repository.readFiles": true,
    "review.batchedSubmit": true,
    "review.editComments": true,
    "review.lineComments": true,
    "review.rangeComments": true,
    "review.read": true,
    "review.replies": true,
    "review.resolveDiscussions": true,
    "review.resolveThreads": true,
    "review.verdictApprove": true,
    "review.verdictComment": true,
    "review.verdictRequestChanges": true,
    "review.viewedMarks": true,
    "reviewers.remove": true,
    "reviewers.request": true,
};

describe("host capability rules", () => {
    it.each(Object.keys(KEYS) as HostCapabilityKey[])("reads %s as unsupported when the report lacks it", (key) => {
        for (const report of [undefined, null, {}, { groups: {} }, { groups: { inbox: {} } }]) {
            expect(hostCapabilityOf(report, key)).toEqual({ reason: "unknown", supported: false });
            expect(isHostCapabilityAvailable(report, key)).toBe(false);
        }
    });

    it("reads a member a driver declared", () => {
        expect(isHostCapabilityAvailable(GITHUB_CAPABILITIES as never, "inbox.needsMyReview")).toBe(true);
    });

    it("reads an unsupported member, and a malformed one, as unsupported", () => {
        // Malformed on purpose: a stored report may carry anything.
        const report = {
            groups: { inbox: { drafts: { supported: true }, mine: { reason: "not_offered", supported: false } } },
        } as unknown as HostCapabilityReportInput;

        expect(isHostCapabilityAvailable(report, "inbox.mine")).toBe(false);
        expect(isHostCapabilityAvailable(report, "inbox.drafts")).toBe(false);
    });

    it("tells marks kept in Neore from marks the host keeps", () => {
        expect(areViewedMarksKeptHere(GITLAB_CAPABILITIES)).toBe(true);
        expect(areViewedMarksKeptHere(GITHUB_CAPABILITIES)).toBe(false);
        expect(areViewedMarksKeptHere({ groups: {} })).toBe(false);
    });

    it("words a reply as posted at once, not with the review", () => {
        expect(hostCapabilityOf(GITHUB_CAPABILITIES as never, "review.replies")).toMatchObject({ degradation: "divergent", supported: true });
    });

    it.each([
        ["GitHub", GITHUB_CAPABILITIES, ["review.resolveDiscussions"]],
        ["GitLab", GITLAB_CAPABILITIES, ["inbox.reasons", "merge.stack"]],
    ])("says of every member whether the %s driver has it, and names the ones it lacks", (_name, report, lacks) => {
        const absent = Object.keys(KEYS).filter((key) => !isHostCapabilityAvailable(report, key as HostCapabilityKey));

        expect(absent).toEqual(lacks);

        for (const key of absent) {
            expect(hostCapabilityOf(report, key as HostCapabilityKey)).toEqual({ reason: "not_offered", supported: false });
        }
    });
});
