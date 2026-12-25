/** Acting on the jobs of a merge request: retrying one, reading its log, and starting what waits for a person. */
import { describe, expect, it } from "vitest";

import { createBoundRequester } from "../origin-fetch";
import { createGitlabDriver } from "./gitlab";
import type { Answer, Call } from "./gitlab-test-support";
import { fakeHost, graphql, HEAD, mergeRequest, MR, ORIGIN, page, PROJECT, REF, refuses } from "./gitlab-test-support";

const driver = createGitlabDriver({ origin: ORIGIN });
const FORK = 42;
const NEW_HEAD = "a".repeat(40);

describe("one job", () => {
    it("is retried by its own call, in the fork when it ran there", async () => {
        const { request, writes } = fakeHost({
            [MR]: mergeRequest({ source_project_id: FORK }),
            "POST /api/v4/projects/5/jobs/8/retry": refuses(403, "403 Forbidden - Job is not retryable"),
            "POST /api/v4/projects/42/jobs/7/retry": {},
        });

        await driver.rerunCheck(request, REF, "42/7");

        expect(writes()).toEqual(["POST /api/v4/projects/42/jobs/7/retry {}"]);
        // A refusal of this call, not a missing right: the person needs the reason.
        await expect(driver.rerunCheck(request, REF, "5/8")).rejects.toMatchObject({ detail: "Job is not retryable", status: 422 });
    });

    it.each(["99/7", "7", "5/7/../8", "group%2Fother/7"])("that is not of this merge request is left alone: %s", async (id) => {
        const { request, writes } = fakeHost({ [MR]: mergeRequest() });

        await expect(driver.rerunCheck(request, REF, id)).rejects.toMatchObject({ status: 404 });
        await expect(driver.readCheckLog(request, REF, id, 1000)).rejects.toMatchObject({ status: 404 });
        expect(writes()).toEqual([]);
    });
});

describe("a job's log", () => {
    const TRACE = "/api/v4/projects/5/jobs/7/trace";
    const logOf = async (answer: Answer) => await driver.readCheckLog(fakeHost({ [MR]: mergeRequest(), [TRACE]: answer }).request, REF, "5/7", 4000);

    it("is cut to the failure, without the marks of GitLab's runner", async () => {
        const log = [
            "section_start:1560896352:step_script[collapsed=true]\r\u{1B}[0K\u{1B}[36;1mExecuting\u{1B}[0;m",
            "2026-12-24T10:00:00.000000Z 01O ok 1",
            "2026-12-24T10:00:01.000000Z 01E ERROR: Job failed: exit code 1",
            "",
        ].join("\n");

        await expect(logOf(() => new Response(log))).resolves.toEqual({
            excerpt: "Executing\nok 1\nERROR: Job failed: exit code 1",
            source: "job_log",
            truncated: false,
        });
    });

    it("that is not there is absent, and one the account may not read is not", async () => {
        await expect(logOf(refuses(404))).resolves.toEqual({ excerpt: "", source: "none", truncated: false });
        await expect(logOf(refuses(403))).resolves.toMatchObject({ refused: true, source: "none" });
        await expect(logOf(refuses(429))).rejects.toMatchObject({ rateLimited: true });
    });

    it("is never fetched from another address", async () => {
        const asked: string[] = [];
        const via = async (input: Request | string | URL): Promise<Response> => {
            const url = new URL(String(input instanceof Request ? input.url : input));

            asked.push(url.origin);

            return url.pathname.endsWith("/trace")
                ? new Response(null, { headers: { location: "https://storage.test/log" }, status: 302 })
                : Response.json(mergeRequest());
        };
        const request = createBoundRequester({ origin: driver.apiOrigin, token: "glpat-test", via });

        await expect(driver.readCheckLog(request, REF, "5/7", 1000)).resolves.toMatchObject({ excerpt: "", refused: true });
        expect(new Set(asked)).toEqual(new Set([ORIGIN]));
    });
});

describe("what waits for a person", () => {
    const job = (id: number, name: string, status: string, extra = {}) => {
        return { allow_failure: false, id, name, status, web_url: null, ...extra };
    };
    const pipeline = (project: number, id: number, jobs: unknown[], bridges: unknown[] = []) => {
        return {
            [`/api/v4/projects/${String(project)}/pipelines/${String(id)}/bridges`]: page(bridges, bridges.length),
            [`/api/v4/projects/${String(project)}/pipelines/${String(id)}/jobs`]: page(jobs, jobs.length),
        };
    };
    const FORK_RUN = `fork:${HEAD}`;
    const forked = (overrides: Record<string, unknown> = {}) =>
        mergeRequest({ head_pipeline: { id: 6, project_id: FORK, status: "success" }, source_project_id: FORK, ...overrides });
    const forkHost = (routes: Record<string, Answer> = {}) =>
        fakeHost({
            "/api/graphql": graphql(),
            ...pipeline(FORK, 6, [job(1, "build", "success")]),
            [`${MR}/pipelines`]: [{ project_id: FORK, sha: HEAD }],
            [`POST ${MR}/pipelines`]: { id: 77, project_id: 5 },
            [MR]: forked(),
            "POST /api/v4/projects/5/pipelines/77/cancel": {},
            [PROJECT]: { builds_access_level: "enabled" },
            ...routes,
        });
    const waiting = async (routes: Record<string, Answer> = {}, headSha = HEAD) => {
        const runs = await driver.listRunsAwaitingApproval!(forkHost(routes).request, REF, headSha);

        return runs.map(({ id }) => id);
    };

    it("is a fork's change that has had no pipeline in this project", async () => {
        await expect(waiting()).resolves.toEqual([FORK_RUN]);
    });

    it.each([
        ["it had one", { [`${MR}/pipelines`]: [{ project_id: 5, sha: HEAD }] }],
        ["the newest is of this project", { ...pipeline(5, 6, []), [MR]: forked({ head_pipeline: { id: 6, project_id: 5, status: "success" } }) }],
        ["the user may start none", { "/api/graphql": graphql({ targetProject: { userPermissions: { createPipeline: false } } }) }],
        ["the project keeps forks out", { [PROJECT]: { ci_allow_fork_pipelines_to_run_in_parent_project: false } }],
        ["the project runs nothing", { [PROJECT]: { builds_access_level: "disabled" } }],
        ["the merge request is closed", { [MR]: forked({ state: "closed" }) }],
    ])("is not one when %s", async (_case, routes) => {
        await expect(waiting(routes)).resolves.toEqual([]);
    });

    it("is nothing for a commit the merge request has left", async () => {
        await expect(waiting({}, NEW_HEAD)).resolves.toEqual([]);
    });

    it("starts the fork's pipeline, for the commit the person saw", async () => {
        const { request, writes } = forkHost();

        await driver.approveRun!(request, REF, FORK_RUN);

        expect(writes()).toEqual(["POST /pipelines {}"]);
    });

    it("stops a pipeline that GitLab ran in the fork instead, and says so", async () => {
        const inFork = { [`POST ${MR}/pipelines`]: { id: 77, project_id: FORK } };
        const stopped = forkHost({ ...inFork, "POST /api/v4/projects/42/pipelines/77/cancel": {} });

        await expect(driver.approveRun!(stopped.request, REF, FORK_RUN)).rejects.toMatchObject({ detail: expect.stringContaining("in the fork"), status: 422 });
        expect(stopped.writes()).toEqual(["POST /pipelines {}", "POST /api/v4/projects/42/pipelines/77/cancel {}"]);
        // Still running there: not a refusal, which would be tried again.
        await expect(driver.approveRun!(forkHost(inFork).request, REF, FORK_RUN)).rejects.toMatchObject({ unconfirmed: true });
    });

    it("starts nothing once the head has moved on, and stops a pipeline that a new commit slipped into", async () => {
        const moved = forkHost({ [MR]: forked({ sha: NEW_HEAD }) });

        await expect(driver.approveRun!(moved.request, REF, FORK_RUN)).rejects.toMatchObject({ status: 409 });
        expect(moved.writes()).toEqual([]);

        let started = false;
        const raced = forkHost({
            [`POST ${MR}/pipelines`]: () => {
                started = true;

                return { id: 77, project_id: 5 };
            },
            [MR]: () => forked(started ? { sha: NEW_HEAD } : {}),
        });

        await expect(driver.approveRun!(raced.request, REF, FORK_RUN)).rejects.toMatchObject({ status: 409 });
        expect(raced.writes()).toEqual(["POST /pipelines {}", "POST /api/v4/projects/5/pipelines/77/cancel {}"]);
    });

    describe("as a manual job", () => {
        const child = (id: number, status: string) => job(id, "child", status, { downstream_pipeline: { id, project_id: 1, status: "manual" } });
        const environmentOf = (id: number, name: string | null) => {
            return { expandedEnvironmentName: name, id: `gid://gitlab/Ci::Build/${String(id)}` };
        };
        const known = graphql({
            headPipeline: {
                downstream: { nodes: [{ jobs: { nodes: [environmentOf(3, null), environmentOf(4, null)] } }] },
                id: "gid://gitlab/Ci::Pipeline/6",
                jobs: { nodes: [environmentOf(1, null), environmentOf(2, null), environmentOf(9, "production")] },
            },
        });
        const heldHost = (answer: Answer = known) =>
            fakeHost({
                "/api/graphql": ({ json }: Call) => ((json as { query: string }).query.includes("expandedEnvironmentName") ? answer : graphql()),
                ...pipeline(
                    1,
                    6,
                    [
                        job(1, "check", "manual", { stage: "test" }),
                        job(2, "docs", "manual", { allow_failure: true }),
                        job(9, "release", "manual"),
                        job(10, "unknown", "manual"),
                    ],
                    [child(7, "manual"), child(8, "success")],
                ),
                ...pipeline(1, 7, [job(3, "eu", "manual")]),
                ...pipeline(1, 8, [job(4, "aside", "manual")]),
                [MR]: mergeRequest({ source_project_id: 1, target_project_id: 1 }),
                "POST /api/v4/projects/1/jobs/1/play": {},
            });

        it("is one that holds the pipeline and deploys nowhere, in a child it waits for too", async () => {
            const { request, writes } = heldHost();
            const runs = await driver.listRunsAwaitingApproval!(request, REF, HEAD);

            expect(runs.map(({ id, name }) => [id, name])).toEqual([
                ["1/1", 'Manual job "check" (stage test)'],
                ["1/3", 'Manual job "child / eu"'],
            ]);

            await driver.approveRun!(request, REF, "1/1");

            expect(writes()).toEqual(["POST /api/v4/projects/1/jobs/1/play {}"]);
        });

        // One that may be left out, one that deploys, and one whose environment nobody could say.
        it.each(["1/2", "1/9", "1/10"])("is never started when it was not offered: %s", async (id) => {
            const { request, writes } = heldHost();

            await expect(driver.approveRun!(request, REF, id)).rejects.toMatchObject({ status: 409 });
            expect(writes()).toEqual([]);
        });

        it("is not offered at all by a server that does not name environments", async () => {
            const { request } = heldHost({ errors: [{ message: "Field 'expandedEnvironmentName' doesn't exist on type 'CiJob'" }] });

            await expect(driver.listRunsAwaitingApproval!(request, REF, HEAD)).resolves.toEqual([]);
        });
    });
});
