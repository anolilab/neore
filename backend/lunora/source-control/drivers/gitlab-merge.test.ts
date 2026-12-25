/** Merging on GitLab, and changing a merge request. */
import { describe, expect, it } from "vitest";

import { DESCRIPTION_CHANGED_REASON } from "../types";
import { createGitlabDriver } from "./gitlab";
import type { Answer, Call } from "./gitlab-test-support";
import { fakeHost, graphql, HEAD, lost, mergeRequest, MR, ORIGIN, page, PROJECT, REF, refuses } from "./gitlab-test-support";

const driver = createGitlabDriver({ origin: ORIGIN });
const MERGE_COMMIT = "9999999999999999999999999999999999999999";
const MERGE = `PUT ${MR}/merge`;
const settings = (overrides: Record<string, unknown> = {}) => {
    return { merge_method: "merge", squash_option: "default_off", ...overrides };
};
const merged = mergeRequest({ merge_commit_sha: MERGE_COMMIT, state: "merged" });

const host = (routes: Record<string, Answer> = {}) =>
    fakeHost({ "/api/graphql": graphql(), [`PUT ${MR}`]: mergeRequest(), [MERGE]: merged, [MR]: mergeRequest(), [PROJECT]: settings(), ...routes });

describe("how it can be merged", () => {
    it.each([
        [{}, {}, ["merge", "squash"]],
        [{}, { squash_on_merge: true }, ["squash", "merge"]],
        [{ squash_option: "never" }, {}, ["merge"]],
        [{ squash_option: "always" }, {}, ["squash"]],
        [{ merge_method: "ff" }, {}, ["rebase", "squash"]],
        [{ merge_method: "rebase_merge" }, {}, ["merge", "squash"]],
        [{ merge_method: undefined }, {}, []],
    ])("reads the project's settings %j and the merge request's %j as %j", async (project, own, methods) => {
        const { request } = host({ [MR]: mergeRequest(own), [PROJECT]: settings(project) });

        await expect(driver.getMergeStatus(request, REF)).resolves.toMatchObject({ methods, stack: null, state: "clean" });
    });

    it.each([
        [{ availableAutoMergeStrategies: [] }, { autoMergeAllowed: false, autoMergeEnabled: false }],
        [
            { autoMergeEnabled: true, availableAutoMergeStrategies: [] },
            { autoMergeAllowed: true, autoMergeEnabled: true },
        ],
        [{ userPermissions: { canApprove: true, canMerge: false } }, { autoMergeAllowed: false, state: "blocked" }],
    ])("reads %j as %j", async (answer, expected) => {
        await expect(driver.getMergeStatus(host({ "/api/graphql": graphql(answer) }).request, REF)).resolves.toMatchObject(expected);
    });
});

describe("a merge", () => {
    it("is one call that names the head, right after the caller's own check", async () => {
        const { request, writes } = host();
        let before: string[] | undefined;
        const beforeWrite = async () => {
            before = writes();
        };

        await expect(driver.mergePullRequest(request, REF, { headSha: HEAD, method: "squash" }, beforeWrite)).resolves.toEqual({ sha: MERGE_COMMIT });
        expect(before).toEqual([]);
        expect(writes()).toEqual([`PUT /merge {"sha":"${HEAD}","squash":true}`]);
    });

    // The merge call passes over `squash: false`: without this the merge request's own setting would squash it.
    describe("without squashing, of a merge request set to squash", () => {
        const squashing = { [MR]: mergeRequest({ squash: true }) };
        const merge = async (routes: Record<string, Answer>, beforeWrite?: () => Promise<void>) => {
            const { request, writes } = host({ ...squashing, ...routes });
            const outcome = await driver.mergePullRequest(request, REF, { headSha: HEAD, method: "merge" }, beforeWrite).catch((error: unknown) => error);

            return { outcome, writes: writes().map((write) => write.replace(`"sha":"${HEAD}",`, "")) };
        };
        const OFF = 'PUT  {"squash":false}';
        const SENT = 'PUT /merge {"squash":false}';

        it("turns the setting off after the caller's check, right before the merge", async () => {
            await expect(merge({})).resolves.toEqual({ outcome: { sha: MERGE_COMMIT }, writes: [OFF, SENT] });
            await expect(
                merge({}, async () => {
                    throw refuses(409);
                }),
            ).resolves.toMatchObject({ outcome: { status: 409 }, writes: [] });
        });

        it("gives the setting back when GitLab refuses the merge, and not while it may be merging", async () => {
            await expect(merge({ [MERGE]: refuses(400) })).resolves.toMatchObject({ outcome: { status: 400 }, writes: [OFF, SENT, 'PUT  {"squash":true}'] });
            await expect(merge({ [MERGE]: lost() })).resolves.toMatchObject({ outcome: { unconfirmed: true }, writes: [OFF, SENT] });
        });

        it("is no merge that may have happened when only the setting got no answer", async () => {
            await expect(merge({ [`PUT ${MR}`]: lost() })).resolves.toMatchObject({ outcome: { status: 422, unconfirmed: false }, writes: [OFF] });
        });
    });

    it("that GitLab took and has not finished is read again, and unconfirmed while it is not merged", async () => {
        const after = async (now: Answer) => {
            let reads = 0;
            const { request } = host({
                [MERGE]: mergeRequest({ state: "locked" }),
                [MR]: () => {
                    reads += 1;

                    return reads === 1 ? mergeRequest() : now;
                },
            });

            return await driver.mergePullRequest(request, REF, { headSha: HEAD, method: "merge" });
        };

        await expect(after(merged)).resolves.toEqual({ sha: MERGE_COMMIT });
        await expect(after(mergeRequest({ state: "locked" }))).rejects.toMatchObject({ unconfirmed: true });
    });

    it.each([
        ["a method the project does not use", { headSha: HEAD, method: "rebase" as const }, 422],
        ["another head", { headSha: "a".repeat(40), method: "merge" as const }, 409],
    ])("sends nothing for %s", async (_case, merge, status) => {
        const { request, writes } = host();

        await expect(driver.mergePullRequest(request, REF, merge)).rejects.toMatchObject({ status });
        expect(writes()).toEqual([]);
    });

    it("sends nothing when the caller's check refuses", async () => {
        const { request, writes } = host();

        await expect(
            driver.mergePullRequest(request, REF, { headSha: HEAD, method: "merge" }, async () => {
                throw refuses(409);
            }),
        ).rejects.toMatchObject({ status: 409 });
        expect(writes()).toEqual([]);
    });

    it("that another tab made at this head is the merge done, and a refusal at another is a refusal", async () => {
        const refusedAt = async (now: unknown) => {
            let reads = 0;
            const { request } = host({
                [MERGE]: refuses(405, "405 Method Not Allowed"),
                [MR]: () => {
                    reads += 1;

                    return reads === 1 ? mergeRequest() : now;
                },
            });

            return await driver.mergePullRequest(request, REF, { headSha: HEAD, method: "merge" });
        };

        await expect(refusedAt(merged)).resolves.toEqual({ sha: MERGE_COMMIT });
        await expect(refusedAt(mergeRequest())).rejects.toMatchObject({ status: 405, unconfirmed: false });
        await expect(refusedAt({ ...merged, sha: "a".repeat(40) })).rejects.toMatchObject({ status: 405, unconfirmed: false });
        await expect(refusedAt(refuses(503))).rejects.toMatchObject({ unconfirmed: true });
    });

    it.each([
        ["an answer that cannot be read", () => new Response("<html>"), { unconfirmed: true }],
        ["a missing right, which GitLab words as a lost sign-in", refuses(401, "401 Unauthorized"), { status: 403 }],
        ["an expired token", refuses(401, "Token is expired."), { status: 401 }],
    ])("does not call %s merged", async (_case, answer, expected) => {
        await expect(driver.mergePullRequest(host({ [MERGE]: answer }).request, REF, { headSha: HEAD, method: "merge" })).rejects.toMatchObject(expected);
    });
});

describe("auto-merge", () => {
    const accepted = (overrides: Record<string, unknown> = {}) => {
        return { data: { mergeRequestAccept: { errors: [], mergeRequest: { autoMergeEnabled: true, state: "opened" }, ...overrides } } };
    };
    const answering = (mutation: Answer, query: Answer = graphql()) => {
        return {
            "/api/graphql": ({ json }: Call) => ((json as { query: string }).query.startsWith("mutation") ? mutation : query),
        };
    };

    it("is turned on by GitLab's own strategy for that head, never by a call that could merge at once", async () => {
        const { calls, request, writes } = host(answering(accepted()));

        await driver.setAutoMerge(request, REF, true, "merge", HEAD);

        expect(writes()).toHaveLength(1);
        expect((calls.at(-1)?.json as { variables: unknown }).variables).toEqual({
            input: { iid: "11", projectPath: "group/sub/project", sha: HEAD, squash: false, strategy: "MERGE_WHEN_CHECKS_PASS" },
        });
    });

    it("is refused, and nothing sent, when there is nothing to wait for", async () => {
        const { request, writes } = host(answering(accepted(), graphql({ availableAutoMergeStrategies: [] })));

        await expect(driver.setAutoMerge(request, REF, true, "merge", HEAD)).rejects.toMatchObject({ status: 422 });
        expect(writes()).toEqual([]);
    });

    it("keeps GitLab's reason, and does not take an unchanged merge request for one set", async () => {
        const failing = async (mutation: Answer) => await driver.setAutoMerge(host(answering(mutation)).request, REF, true, "merge", HEAD);

        await expect(failing(accepted({ errors: ["The merge-head is not at the anticipated SHA"] }))).rejects.toMatchObject({
            detail: "The merge-head is not at the anticipated SHA",
            status: 422,
        });
        await expect(failing(accepted({ mergeRequest: { autoMergeEnabled: false, state: "opened" } }))).rejects.toMatchObject({ unconfirmed: true });
        await expect(failing(new Response("<html>"))).rejects.toMatchObject({ unconfirmed: true });
    });

    it("is turned off, and an answer of 201 that says otherwise is a refusal", async () => {
        const CANCEL = `POST ${MR}/cancel_merge_when_pipeline_succeeds`;
        const waiting = { [MR]: mergeRequest({ merge_when_pipeline_succeeds: true }) };
        const { request, writes } = host({ ...waiting, [CANCEL]: { status: "success" } });

        await driver.setAutoMerge(request, REF, false, "merge", HEAD);

        expect(writes()).toEqual(["POST /cancel_merge_when_pipeline_succeeds {}"]);

        const failed = host({ ...waiting, [CANCEL]: { http_status: 406, message: "Can't cancel the automatic merge", status: "error" } });

        await expect(driver.setAutoMerge(failed.request, REF, false, "merge", HEAD)).rejects.toMatchObject({ detail: "Can't cancel the automatic merge" });
        await expect(driver.setAutoMerge(host({ [MR]: merged }).request, REF, false, "merge", HEAD)).rejects.toMatchObject({ status: 409 });
    });
});

describe("an edit", () => {
    it("sends the changed fields alone, with no line GitLab would run", async () => {
        const { request, writes } = host({ [`PUT ${MR}`]: mergeRequest({ description: "New\n /merge" }) });

        await driver.editPullRequest(request, REF, { body: "New\r\n/merge\n", bodyAtRead: "Fixes the thing" });

        expect(writes()).toEqual([String.raw`PUT  {"description":"New\n /merge\n"}`]);
    });

    it.each([
        ["changed since it was read", mergeRequest({ description: "Someone else's" }), { detail: DESCRIPTION_CHANGED_REASON, status: 409 }],
        ["is longer than a reader was given", mergeRequest({ description: "x".repeat(70_000) }), { status: 422 }],
    ])("leaves a description alone that %s", async (_case, current, expected) => {
        const { request, writes } = host({ [MR]: current });

        await expect(driver.editPullRequest(request, REF, { body: "New", bodyAtRead: "Fixes the thing" })).rejects.toMatchObject(expected);
        expect(writes()).toEqual([]);
    });

    it("is unconfirmed when GitLab kept something else", async () => {
        await expect(driver.editPullRequest(host().request, REF, { title: "Another title" })).rejects.toMatchObject({ unconfirmed: true });
    });
});

describe("reviewers", () => {
    const reviewer = (username: string, id = 1) => {
        return { state: "unreviewed", user: { id, username } };
    };
    const add = async (before: string[], after: string[], logins: string[], answer: Record<string, unknown> = {}) => {
        let reads = 0;
        const fake = host({
            "/api/graphql": ({ json }: Call) =>
                (json as { query: string }).query.startsWith("mutation") ? { data: { mergeRequestSetReviewers: { errors: [] } } } : graphql(answer),
            [`${MR}/reviewers`]: () => {
                reads += 1;

                return (reads === 1 ? before : after).map((name) => reviewer(name));
            },
        });

        await driver.requestReviewers(fake.request, REF, logins);

        return fake;
    };

    it("are added to the ones already there", async () => {
        const { calls } = await add(["ada"], ["ada", "Bob"], ["Ada", "bob"]);
        const mutation = calls.find(({ json }) => (json as { query?: string } | undefined)?.query?.startsWith("mutation"));

        expect((mutation?.json as { variables: unknown }).variables).toEqual({
            input: { iid: "11", operationMode: "APPEND", projectPath: "group/sub/project", reviewerUsernames: ["bob"] },
        });
    });

    it("that GitLab passed over are named", async () => {
        await expect(add([], ["ada"], ["ada", "nobody"])).rejects.toMatchObject({ detail: expect.stringContaining("nobody"), status: 422 });
    });

    it("past the one a free project allows are refused, since GitLab would drop them without a word", async () => {
        await expect(add(["ada"], ["ada"], ["bob"], { allowsMultipleReviewers: false })).rejects.toMatchObject({
            detail: expect.stringContaining("one reviewer"),
        });
    });

    it.each([
        ["ada.lovelace_1", true],
        ["_a", true],
        ["-ada", false],
        ["ada.", false],
        ["ada.git", false],
        ["ada/../x", false],
    ])("take %s as a username: %s", (login, expected) => {
        expect(driver.isReviewerLogin(login)).toBe(expected);
    });
});

describe("opening a merge request", () => {
    const LIST = `${PROJECT}/merge_requests`;

    it("sends the branches as they are, and keeps no link to another server", async () => {
        const { request, writes } = host({ [`POST ${LIST}`]: { iid: 12, web_url: "https://elsewhere.test/12" } });
        const input = { base: "main", body: "/approve", head: "feat/a+b", repository: REF.repository, title: "A" };

        await expect(driver.createPullRequest!(request, input)).resolves.toEqual({ url: `${ORIGIN}/group/sub/project/-/merge_requests/12` });
        expect(writes()).toEqual(['POST /merge_requests {"description":" /approve","source_branch":"feat/a+b","target_branch":"main","title":"A"}']);
    });

    it("finds the one from the project's own branch, past a fork's branch of the same name", async () => {
        const entry = (iid: number, source: number) => {
            return { iid, source_project_id: source, target_project_id: 5, web_url: null };
        };
        const { request } = host({ [LIST]: ({ query }: Call) => (query["page"] === 1 ? page([entry(7, 42)], 101, "2") : page([entry(8, 5)], 101)) });
        const none = host({ [LIST]: page([entry(7, 42)], 1) });

        await expect(driver.findOpenPullRequest!(request, { head: "fix", repository: REF.repository })).resolves.toEqual({
            url: `${ORIGIN}/group/sub/project/-/merge_requests/8`,
        });
        await expect(driver.findOpenPullRequest!(none.request, { head: "fix", repository: REF.repository })).resolves.toBeUndefined();
    });

    describe("that reverts a merged one", () => {
        const BRANCH = "revert-11-99999999";
        const steps = (routes: Record<string, Answer> = {}) =>
            host({
                [`DELETE ${PROJECT}/repository/branches/${BRANCH}`]: {},
                [`POST ${LIST}`]: { iid: 13, web_url: null },
                [`POST ${PROJECT}/repository/branches`]: {},
                [`POST ${PROJECT}/repository/commits/${MERGE_COMMIT}/revert`]: {},
                [LIST]: page([], 0),
                [MR]: merged,
                ...routes,
            });

        it("takes the merge commit back on a branch of its own", async () => {
            const { request, writes } = steps();

            await expect(driver.revertPullRequest(request, REF, {})).resolves.toMatchObject({ number: 13, repository: REF.repository });
            expect(writes()).toEqual([
                `POST /repository/branches {"branch":"${BRANCH}","ref":"main"}`,
                `POST /repository/commits/${MERGE_COMMIT}/revert {"branch":"${BRANCH}"}`,
                expect.stringContaining(`"source_branch":"${BRANCH}"`),
            ]);
        });

        it("leaves no branch behind when the commit cannot be reverted", async () => {
            const { request, writes } = steps({ [`POST ${PROJECT}/repository/commits/${MERGE_COMMIT}/revert`]: refuses(400, "Commit revert failed") });

            await expect(driver.revertPullRequest(request, REF, {})).rejects.toMatchObject({ detail: "Commit revert failed", status: 400 });
            expect(writes().at(-1)).toBe(`DELETE /repository/branches/${BRANCH} null`);
        });

        it("keeps the branch when the merge request may be there, and finds it by that branch", async () => {
            const { request, writes } = steps({ [`POST ${LIST}`]: lost() });

            await expect(driver.revertPullRequest(request, REF, {})).rejects.toMatchObject({ unconfirmed: true });
            expect(writes().some((write) => write.startsWith("DELETE"))).toBe(false);

            const again = steps({ [LIST]: page([{ iid: 13, source_project_id: 5, target_project_id: 5, web_url: null }], 1) });

            await expect(driver.revertPullRequest(again.request, REF, {})).resolves.toMatchObject({ number: 13 });
            expect(again.writes()).toEqual([]);
        });

        describe("goes on from the branch an earlier try left", () => {
            const again = (commits: string[]) =>
                steps({
                    [`${PROJECT}/repository/commits`]: commits.map((message) => {
                        return { message };
                    }),
                    [`POST ${PROJECT}/repository/branches`]: refuses(400, "Branch already exists"),
                });
            const REVERT = `POST /repository/commits/${MERGE_COMMIT}/revert {"branch":"${BRANCH}"}`;

            it("reverting the commit when that never happened", async () => {
                const { calls, request, writes } = again([]);

                await expect(driver.revertPullRequest(request, REF, {})).resolves.toMatchObject({ number: 13 });
                expect(writes()[1]).toBe(REVERT);
                expect(calls.find(({ path }) => path.endsWith("/repository/commits"))?.query).toMatchObject({ ref_name: `main..${BRANCH}` });
            });

            it.each(["This reverts merge request !11", `This reverts commit ${MERGE_COMMIT}`])(
                "and only opening the merge request when it holds: %s",
                async (line) => {
                    const { request, writes } = again([`Revert "Fix the thing"\n\n${line}`]);

                    await expect(driver.revertPullRequest(request, REF, {})).resolves.toMatchObject({ number: 13 });
                    expect(writes()).not.toContain(REVERT);
                },
            );

            it.each([[["My own work"]], [["This reverts merge request !110"]], [["This reverts merge request !11", "My own work"]]])(
                "but not from one that holds somebody's work: %j",
                async (commits) => {
                    const { request, writes } = again(commits);

                    await expect(driver.revertPullRequest(request, REF, {})).rejects.toMatchObject({ detail: expect.stringContaining(BRANCH), status: 422 });
                    expect(writes()).toHaveLength(1);
                },
            );
        });

        it("reverts a fast-forward of one commit, and refuses one of several", async () => {
            const forwarded = (commitCount: number) =>
                steps({
                    "/api/graphql": graphql({ commitCount }),
                    [`POST ${PROJECT}/repository/commits/${HEAD}/revert`]: {},
                    [MR]: mergeRequest({ state: "merged" }),
                });

            await expect(driver.revertPullRequest(forwarded(1).request, REF, {})).resolves.toMatchObject({ number: 13 });

            const several = forwarded(2);

            await expect(driver.revertPullRequest(several.request, REF, {})).rejects.toMatchObject({ status: 422 });
            expect(several.writes()).toEqual([]);
        });
    });
});

describe("the branch a merge came from", () => {
    const BRANCH = `${PROJECT}/repository/branches/fix%2Fthing`;
    const DEFAULTS = { [BRANCH]: { can_push: true, protected: false }, [PROJECT]: settings({ default_branch: "main" }) };

    it.each([
        ["may go", {}, "offered"],
        ["goes already, as the merge request is set to", { [MR]: mergeRequest({ force_remove_source_branch: true }) }, "chosen"],
        ["stays when it is protected", { [BRANCH]: { can_push: true, protected: true } }, "none"],
        ["stays when the account may not push to it", { [BRANCH]: { can_push: false, protected: false } }, "none"],
        ["stays when it is the default one", { [PROJECT]: settings({ default_branch: "fix/thing" }) }, "none"],
        ["stays when it is a fork's", { [MR]: mergeRequest({ source_project_id: 9 }) }, "none"],
        ["is gone already", { [BRANCH]: refuses(404) }, "none"],
    ])("%s", async (_case, routes, branchDeletion) => {
        await expect(driver.getMergeStatus(host({ ...DEFAULTS, ...routes }).request, REF)).resolves.toMatchObject({ branchDeletion });
    });

    it("goes in the merge call, with the words of the squash commit", async () => {
        const { request, writes } = host(DEFAULTS);

        await driver.mergePullRequest(request, REF, { commit: { body: "Why", title: "What" }, deleteSourceBranch: true, headSha: HEAD, method: "squash" });

        expect(writes()).toEqual([
            String.raw`PUT /merge {"sha":"${HEAD}","squash":true,"should_remove_source_branch":true,"squash_commit_message":"What\n\nWhy"}`,
        ]);
    });

    it("is not deleted where that is not offered, whoever asks, and then nothing is merged", async () => {
        const { request, writes } = host({ ...DEFAULTS, [BRANCH]: { can_push: true, protected: true } });

        await expect(driver.mergePullRequest(request, REF, { deleteSourceBranch: true, headSha: HEAD, method: "merge" })).rejects.toMatchObject({
            detail: expect.stringContaining("Nothing was merged"),
            status: 422,
        });
        expect(writes()).toEqual([]);
    });

    // The merge call passes over `false`, so the merge request's own setting would delete it.
    it("is kept when the person says so, though the merge request is set to delete it", async () => {
        const { request, writes } = host({ ...DEFAULTS, [MR]: mergeRequest({ force_remove_source_branch: true }) });

        await driver.mergePullRequest(request, REF, { deleteSourceBranch: false, headSha: HEAD, method: "merge" });

        expect(writes()).toEqual(['PUT  {"remove_source_branch":false}', `PUT /merge {"sha":"${HEAD}","squash":false}`]);
    });
});

describe("labels and reviewers", () => {
    const ada = { id: 7, username: "ada" };
    const change = { addLabels: ["bug", "ui"], addReviewers: ["Ada"], removeLabels: ["old"], removeReviewers: ["root"] };
    const routes = {
        "/api/v4/users": [ada],
        [`${PROJECT}/labels/bug`]: { name: "bug" },
        [`${PROJECT}/labels/ui`]: { name: "ui" },
    };

    it("change in one call, and come back as the host has them", async () => {
        let reads = 0;
        const { request, writes } = host({
            ...routes,
            [MR]: () => {
                reads += 1;

                // A tier that takes one label of a kind passes over the other without a word.
                return mergeRequest(reads === 1 ? { labels: ["old"], reviewers: [{ id: 1, username: "root" }] } : { labels: ["bug"], reviewers: [ada] });
            },
        });

        await expect(driver.changeLabelsAndReviewers?.(request, REF, change)).resolves.toEqual({ labels: ["bug"], reviewers: ["ada"] });
        expect(writes()).toEqual(['PUT  {"add_labels":"bug,ui","remove_labels":"old","reviewer_ids":[7]}']);
    });

    it.each([
        ["a label the project does not have, which GitLab would make up", { [`${PROJECT}/labels/ui`]: refuses(404) }, 'no label "ui"'],
        ["a person GitLab does not know", { "/api/v4/users": [] }, 'no user "Ada"'],
    ])("send nothing for %s", async (_case, over, detail) => {
        const { request, writes } = host({ ...routes, ...over });

        await expect(driver.changeLabelsAndReviewers?.(request, REF, change)).rejects.toMatchObject({ detail: expect.stringContaining(detail) });
        expect(writes()).toEqual([]);
    });

    it("takes the last reviewer away", async () => {
        const { request, writes } = host({ [MR]: mergeRequest({ reviewers: [{ id: 1, username: "root" }] }) });

        await driver.changeLabelsAndReviewers?.(request, REF, { addLabels: [], addReviewers: [], removeLabels: [], removeReviewers: ["root"] });

        expect(writes()).toEqual(['PUT  {"reviewer_ids":[0]}']);
    });
});

describe("who may push to a fork's branch", () => {
    it("is read for a fork alone", async () => {
        const read = async (own: Record<string, unknown>) => await driver.getPullRequest(host({ [MR]: mergeRequest(own) }).request, REF);

        await expect(read({ allow_collaboration: true, source_project_id: 9 })).resolves.toMatchObject({ maintainerEdits: true });
        await expect(read({ allow_collaboration: true })).resolves.not.toHaveProperty("maintainerEdits");
    });

    it("counts as changed only when GitLab says so", async () => {
        const { request, writes } = host({ [`PUT ${MR}`]: mergeRequest({ allow_collaboration: true }) });

        await driver.setMaintainerEdits?.(request, REF, true);

        expect(writes()).toEqual(['PUT  {"allow_collaboration":true}']);
        await expect(driver.setMaintainerEdits?.(host().request, REF, true)).rejects.toMatchObject({ status: 422 });
    });
});
