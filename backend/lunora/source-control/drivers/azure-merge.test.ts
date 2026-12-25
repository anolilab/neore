import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DESCRIPTION_CHANGED_REASON } from "../types";
import {
    ADA,
    ARTIFACT,
    CONNECTION,
    driver,
    GRACE,
    HEAD,
    listed,
    MERGE,
    organization,
    ORIGIN,
    POLICIES,
    PROJECT_ID,
    PULL,
    pull,
    REF,
    refusal,
    REPO,
    REPO_ID,
    REPOSITORY,
    tip,
} from "./azure.fixtures";

const ME = "/acme/_apis/connectionData";
const STRATEGIES = `/acme/${PROJECT_ID}/_apis/git/policy/configurations`;
const MERGE_STRATEGY = "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab";
const PATCH = `PATCH ${PULL}`;
const NOBODY = "00000000-0000-0000-0000-000000000000";

const merged = pull({ closedDate: "2026-12-03T10:00:00Z", status: "completed" });
const evaluation = (status: string, isBlocking: boolean) => {
    return {
        artifactId: ARTIFACT,
        configuration: { isBlocking, isEnabled: true, settings: {}, type: { displayName: "Comment requirements", id: "c6a1889d-b943-4856-b76f-9e46bb6b0df2" } },
        evaluationId: "e1",
        status,
    };
};
const strategy = (settings: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    return { isBlocking: true, isEnabled: true, settings, type: { id: MERGE_STRATEGY }, ...over };
};

beforeEach(() => {
    // A merge and a revert run in the background on the host, and are looked at once a second.
    vi.spyOn(globalThis, "setTimeout").mockImplementation((run: () => void) => {
        queueMicrotask(run);

        return 0 as never;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("what may be merged, and how", () => {
    it.each([
        ["no policy", [], ["merge", "rebase", "squash"]],
        ["squash alone", [strategy({ allowSquash: true })], ["squash"]],
        [
            "two policies that agree on one way",
            [strategy({ allowNoFastForward: true, allowSquash: true }), strategy({ allowRebase: true, allowSquash: true })],
            ["squash"],
        ],
        ["the oldest kind of the policy", [strategy({ useSquashMerge: true })], ["squash"]],
        ["the semi-linear merge alone", [strategy({ allowRebaseMerge: true })], []],
        ["a policy that is turned off", [strategy({ allowSquash: true }, { isEnabled: false })], ["merge", "rebase", "squash"]],
    ])("offers the ways %s allows", async (_name, configurations, methods) => {
        const { request, sent } = organization({ [POLICIES]: listed(), [PULL]: pull(), [STRATEGIES]: listed(...configurations) });
        const status = await driver.getMergeStatus(request, REF);

        expect([...status.methods]).toEqual(methods);
        expect(sent.find((entry) => entry.path === STRATEGIES)?.query).toMatchObject({
            policyType: MERGE_STRATEGY,
            refName: "refs/heads/main",
            repositoryId: REPO_ID,
        });
    });

    it.each([
        [pull(), [evaluation("approved", true)], "clean"],
        [pull(), [evaluation("queued", true)], "blocked"],
        [pull(), [evaluation("rejected", false)], "unstable"],
        [pull(), [evaluation("queued", false)], "clean"],
        [pull(), [evaluation("notApplicable", true)], "clean"],
        [pull({ mergeStatus: "conflicts" }), [evaluation("queued", true)], "conflicting"],
    ])("reads the state from the test merge and the policies (%#)", async (stored, evaluations, state) => {
        const { request } = organization({ [POLICIES]: listed(...evaluations), [PULL]: stored, [STRATEGIES]: listed() });

        await expect(driver.getMergeStatus(request, REF)).resolves.toMatchObject({ autoMergeAllowed: true, autoMergeEnabled: false, stack: null, state });
    });

    it("tells whether auto-complete is on", async () => {
        const { request } = organization({
            [POLICIES]: listed(),
            [PULL]: [pull({ autoCompleteSetBy: ADA }), pull({ autoCompleteSetBy: { id: NOBODY } })],
            [STRATEGIES]: listed(),
        });

        await expect(driver.getMergeStatus(request, REF)).resolves.toMatchObject({ autoMergeEnabled: true });
        await expect(driver.getMergeStatus(request, REF)).resolves.toMatchObject({ autoMergeEnabled: false });
    });
});

describe("the branch a merge came from", () => {
    const SOURCE = "refs/heads/fix/thing";
    const PULLS = `${REPO}/pullrequests`;
    const routes = (over: Record<string, unknown> = {}) => {
        return { [POLICIES]: listed(), [PULL]: pull(), [REPO]: { defaultBranch: "refs/heads/main" }, [STRATEGIES]: listed(), ...over };
    };
    const guard = (sent: { query: Record<string, string> }) => (sent.query["refName"] === SOURCE ? listed(strategy({ allowSquash: true })) : listed());

    it.each([
        ["may go", {}, "offered"],
        ["goes already, as the pull request is set to", { [PULL]: pull({ completionOptions: { deleteSourceBranch: true } }) }, "chosen"],
        ["stays when a policy guards it", { [STRATEGIES]: guard }, "none"],
        ["stays when it is the default one", { [REPO]: { defaultBranch: SOURCE } }, "none"],
        ["stays when another open pull request is to merge into it", { [PULLS]: listed(pull({ pullRequestId: 8 })) }, "none"],
        ["stays when it is a fork's", { [PULL]: pull({ forkSource: {}, status: "completed" }) }, "none"],
    ])("%s", async (_case, over, branchDeletion) => {
        await expect(driver.getMergeStatus(organization(routes(over)).request, REF)).resolves.toMatchObject({ branchDeletion });
    });

    it("goes with the merge, and the squash commit is worded as asked", async () => {
        const { request, writes } = organization(routes({ [PATCH]: merged }));

        await driver.mergePullRequest(request, REF, { commit: { body: "", title: "What" }, deleteSourceBranch: true, headSha: HEAD, method: "squash" });

        expect(writes()[0]?.json).toMatchObject({ completionOptions: { deleteSourceBranch: true, mergeCommitMessage: "What" } });
    });

    it("is not deleted where that is not offered, whoever asks, and then nothing is merged", async () => {
        const { request, writes } = organization(routes({ [STRATEGIES]: guard }));

        await expect(driver.mergePullRequest(request, REF, { deleteSourceBranch: true, headSha: HEAD, method: "merge" })).rejects.toMatchObject({
            status: 422,
        });
        expect(writes()).toEqual([]);
    });
});

describe("merging", () => {
    it("names the head the person saw, never asks to pass the policies by, and waits for the merge to have run", async () => {
        const { request, writes } = organization({
            [PATCH]: pull({ mergeStatus: "queued", status: "completed" }),
            [PULL]: [pull({ mergeStatus: "queued" }), merged],
        });
        const beforeWrite = vi.fn(async () => {
            expect(writes()).toEqual([]);
        });

        await expect(driver.mergePullRequest(request, REF, { headSha: HEAD, method: "squash" }, beforeWrite)).resolves.toEqual({ sha: MERGE });
        expect(beforeWrite).toHaveBeenCalledTimes(1);
        expect(writes().map((entry) => entry.json)).toEqual([
            { completionOptions: { bypassPolicy: false, mergeStrategy: "squash" }, lastMergeSourceCommit: { commitId: HEAD }, status: "completed" },
        ]);
    });

    it("hands on the host's reason when the merge it accepted fails", async () => {
        const { request } = organization({
            [PATCH]: pull({ mergeStatus: "queued" }),
            [PULL]: pull({ mergeFailureMessage: "A policy is not met", mergeStatus: "rejectedByPolicy" }),
        });

        await expect(driver.mergePullRequest(request, REF, { headSha: HEAD, method: "merge" })).rejects.toMatchObject({
            detail: "A policy is not met",
            status: 405,
        });
    });

    it.each([
        ["never settles", pull({ mergeStatus: "queued" })],
        ["cannot be looked at", refusal(503, "down")],
        ["ended at another head", { ...merged, lastMergeSourceCommit: { commitId: "d".repeat(40) } }],
    ])("does not say a merge failed that %s", async (_name, later) => {
        const { request } = organization({ [PATCH]: pull({ mergeStatus: "queued" }), [PULL]: later });

        await expect(driver.mergePullRequest(request, REF, { headSha: HEAD, method: "merge" })).rejects.toMatchObject({ unconfirmed: true });
    });

    it("refuses when the branch moved", async () => {
        const { request } = organization({ [ME]: CONNECTION, [PATCH]: refusal(409, "TF401192: The source branch has been modified."), [PULL]: pull() });

        await expect(driver.mergePullRequest(request, REF, { headSha: HEAD, method: "merge" })).rejects.toMatchObject({
            detail: expect.stringContaining("TF401192"),
            status: 409,
        });
    });

    it.each([
        ["the same merge from another tab", { closedBy: ADA, completionOptions: { mergeStrategy: "squash" } }, null],
        [
            "another person",
            { closedBy: GRACE, completionOptions: { mergeStrategy: "squash" } },
            `${GRACE.uniqueName} already merged this pull request as a squash.`,
        ],
        [
            "another way",
            { closedBy: ADA, completionOptions: { mergeStrategy: "noFastForward" } },
            `${ADA.uniqueName} already merged this pull request with a merge commit.`,
        ],
        [
            "another commit",
            { closedBy: ADA, completionOptions: { mergeStrategy: "squash" }, lastMergeSourceCommit: { commitId: "e".repeat(40) } },
            `${ADA.uniqueName} already merged this pull request as a squash, at another commit than the one you saw.`,
        ],
    ])("says what happened to a pull request that is merged already: %s", async (_name, over, detail) => {
        const { request } = organization({
            [ME]: CONNECTION,
            [PATCH]: refusal(400, "TF401181: The pull request cannot be edited due to its state."),
            [PULL]: { ...merged, ...over },
        });
        const merging = driver.mergePullRequest(request, REF, { headSha: HEAD, method: "squash" });

        await (detail === null ? expect(merging).resolves.toEqual({ sha: MERGE }) : expect(merging).rejects.toMatchObject({ detail, status: 409 }));
    });

    it("says which rule stands in the way when the account may not merge", async () => {
        const { request } = organization({ [PATCH]: refusal(403, "TF402455: Pushes to this branch are not permitted; use a pull request.") });

        await expect(driver.mergePullRequest(request, REF, { headSha: HEAD, method: "merge" })).rejects.toMatchObject({
            detail: expect.stringContaining("TF402455"),
            status: 422,
        });
    });

    it("sends nothing when the caller's last check refuses", async () => {
        const { request, writes } = organization({ [PATCH]: merged });

        await expect(
            driver.mergePullRequest(request, REF, { headSha: HEAD, method: "merge" }, async () => {
                throw new Error("the base moved");
            }),
        ).rejects.toThrow("the base moved");
        expect(writes()).toEqual([]);
    });
});

describe("auto-complete", () => {
    it("is turned on in the person's name for the head they saw, and off again", async () => {
        const { request, writes } = organization({ [ME]: CONNECTION, [PATCH]: [pull({ autoCompleteSetBy: ADA }), pull()], [PULL]: pull() });

        await driver.setAutoMerge(request, REF, true, "rebase", HEAD);
        await driver.setAutoMerge(request, REF, false, "rebase", "");
        expect(writes().map((entry) => entry.json)).toEqual([
            { autoCompleteSetBy: { id: ADA.id }, completionOptions: { bypassPolicy: false, mergeStrategy: "rebase" } },
            { autoCompleteSetBy: { id: NOBODY } },
        ]);
    });

    it("is not turned on for a head the person did not see", async () => {
        const { request, writes } = organization({ [`${REPO}/refs`]: tip("d".repeat(40)), [ME]: CONNECTION, [PULL]: pull() });

        await expect(driver.setAutoMerge(request, REF, true, "merge", HEAD)).rejects.toMatchObject({ status: 409 });
        expect(writes()).toEqual([]);
    });

    it("is turned off again when changes were pushed while it was turned on", async () => {
        const { request, writes } = organization({
            [`${REPO}/refs`]: [tip(HEAD), tip("d".repeat(40))],
            [ME]: CONNECTION,
            [PATCH]: [pull({ autoCompleteSetBy: ADA }), pull()],
            [PULL]: pull(),
        });

        await expect(driver.setAutoMerge(request, REF, true, "merge", HEAD)).rejects.toMatchObject({
            detail: expect.stringContaining("off again"),
            status: 409,
        });
        expect(writes().at(-1)?.json).toEqual({ autoCompleteSetBy: { id: NOBODY } });
    });

    it("says so when the host merged at once, with changes nobody looked at", async () => {
        const { request } = organization({
            [ME]: CONNECTION,
            [PATCH]: merged,
            [PULL]: [pull(), { ...merged, lastMergeSourceCommit: { commitId: "d".repeat(40) } }],
        });

        await expect(driver.setAutoMerge(request, REF, true, "merge", HEAD)).rejects.toMatchObject({
            detail: expect.stringContaining("already merged"),
            status: 409,
        });
    });

    it("cannot say how it stands when the head cannot be read after it", async () => {
        const { request } = organization({ [ME]: CONNECTION, [PATCH]: pull({ autoCompleteSetBy: ADA }), [PULL]: [pull(), refusal(503, "down")] });

        await expect(driver.setAutoMerge(request, REF, true, "merge", HEAD)).rejects.toMatchObject({ unconfirmed: true });
    });

    it("is not said to be on when the host does not say so", async () => {
        const { request } = organization({ [ME]: CONNECTION, [PATCH]: pull(), [PULL]: pull() });

        await expect(driver.setAutoMerge(request, REF, true, "merge", HEAD)).rejects.toMatchObject({ status: 0 });
    });
});

describe("changing the title and description", () => {
    it("sends only what changed", async () => {
        const { request, writes } = organization({ [PATCH]: pull({ title: "Better" }) });

        await driver.editPullRequest(request, REF, { title: " Better " });
        expect(writes().map((entry) => entry.json)).toEqual([{ title: "Better" }]);
    });

    it("leaves a description alone that changed since it was read, or that the host would refuse", async () => {
        const { request, writes } = organization({ [PATCH]: pull(), [PULL]: pull({ description: "newer" }) });

        await expect(driver.editPullRequest(request, REF, { body: "mine", bodyAtRead: "older" })).rejects.toMatchObject({
            detail: DESCRIPTION_CHANGED_REASON,
            status: 409,
        });
        await expect(driver.editPullRequest(request, REF, { body: "x".repeat(4001) })).rejects.toMatchObject({
            detail: expect.stringContaining("4000"),
            status: 422,
        });
        expect(writes()).toEqual([]);
    });

    it("does not call an edit done that the host did not keep", async () => {
        const { request } = organization({ [PATCH]: pull({ title: "Other" }) });

        await expect(driver.editPullRequest(request, REF, { title: "Better" })).rejects.toMatchObject({ unconfirmed: true });
    });
});

describe("opening a pull request", () => {
    const input = { base: "main", body: "Why", head: "fix/thing", repository: REPOSITORY, title: "Fix" };
    const url = `${ORIGIN}/acme/My%20Project/_git/app/pullrequest/7`;

    it("opens it for a pushed branch", async () => {
        const { request, writes } = organization({ [`POST ${REPO}/pullrequests`]: pull() });

        await expect(driver.createPullRequest?.(request, input)).resolves.toEqual({ url });
        expect(writes()[0]?.json).toEqual({ description: "Why", sourceRefName: "refs/heads/fix/thing", targetRefName: "refs/heads/main", title: "Fix" });
        await expect(driver.createPullRequest?.(request, { ...input, head: "two words" })).rejects.toMatchObject({ status: 404 });
    });

    it("finds the one already open from a branch, not a fork's of the same name", async () => {
        const { request, sent } = organization({ [`${REPO}/pullrequests`]: listed(pull({ forkSource: { name: "x" }, pullRequestId: 6 }), pull()) });

        await expect(driver.findOpenPullRequest?.(request, { head: "fix/thing", repository: REPOSITORY })).resolves.toEqual({ url });
        expect(sent[0]?.query).toMatchObject({ "searchCriteria.sourceRefName": "refs/heads/fix/thing", "searchCriteria.status": "active" });
    });
});

describe("reverting", () => {
    const REVERTS = `${REPO}/reverts`;
    const BRANCH = `refs/heads/revert-7-${MERGE.slice(0, 8)}`;
    const revert = (status: string, over: Record<string, unknown> = {}) => {
        return { parameters: { source: { pullRequestId: 7 } }, revertId: 19, status, ...over };
    };
    const opened = pull({ pullRequestId: 8, sourceRefName: BRANCH });
    const routes = {
        [`${REPO}/pullrequests`]: listed(),
        [`${REVERTS}/19`]: [revert("inProgress"), revert("completed")],
        [`POST ${REPO}/pullrequests`]: opened,
        [`POST ${REVERTS}`]: revert("queued"),
        [PULL]: merged,
        [REVERTS]: refusal(404, "none"),
    };

    it("has the host make the branch, waits for it, and opens a pull request from it", async () => {
        const { request, writes } = organization(routes);

        await expect(driver.revertPullRequest(request, REF, {})).resolves.toEqual({
            number: 8,
            repository: REPOSITORY,
            url: `${ORIGIN}/acme/My%20Project/_git/app/pullrequest/8`,
        });
        expect(writes().map((entry) => entry.json)).toEqual([
            { generatedRefName: BRANCH, ontoRefName: "refs/heads/main", repository: { id: REPO_ID }, source: { pullRequestId: 7 } },
            {
                description: "Reverts pull request 7, which was merged into main.",
                sourceRefName: BRANCH,
                targetRefName: "refs/heads/main",
                title: 'Revert "Fix the thing"',
            },
        ]);
    });

    it("goes on where an earlier try stopped, and never makes a second one", async () => {
        const branched = organization({ ...routes, [REVERTS]: revert("completed") });

        await driver.revertPullRequest(branched.request, REF, {});
        expect(branched.writes().map((entry) => entry.path)).toEqual([`${REPO}/pullrequests`]);

        const open = organization({ ...routes, [`${REPO}/pullrequests`]: listed(opened) });

        await expect(driver.revertPullRequest(open.request, REF, {})).resolves.toMatchObject({ number: 8 });
        expect(open.writes()).toEqual([]);
    });

    it("says why when the host cannot make it", async () => {
        const { request } = organization({ ...routes, [`${REVERTS}/19`]: revert("failed", { detailedStatus: { conflict: true, failureMessage: null } }) });

        await expect(driver.revertPullRequest(request, REF, {})).rejects.toMatchObject({ detail: expect.stringContaining("conflicts"), status: 422 });
    });

    it("reverts only what was merged", async () => {
        const { request, writes } = organization({ ...routes, [PULL]: pull() });

        await expect(driver.revertPullRequest(request, REF, {})).rejects.toMatchObject({ status: 422 });
        expect(writes()).toEqual([]);
    });
});
