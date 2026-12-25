import { describe, expect, it } from "vitest";

import {
    ARTIFACT,
    BASE,
    driver,
    HEAD,
    listed,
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
    tip,
} from "./azure.fixtures";

const BUILD = "0609b952-1397-4640-95ec-e00a01b2c241";
const STATUS = "cbdc66da-9728-4af8-aada-9a5a32e4a226";
const REVIEWERS = "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd";
const EVALUATION = "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9";
const ON_COMMIT = `${REPO}/commits/${HEAD}/statuses`;
const ON_PULL = `${PULL}/statuses`;
const BUILDS = `/acme/${PROJECT_ID}/_apis/build/builds`;
const buildPage = (id: number): string => `${ORIGIN}/acme/My%20Project/_build/results?buildId=${String(id)}`;

const evaluation = (type: string, status: string, over: { context?: object; isBlocking?: boolean; settings?: object } = {}) => {
    return {
        artifactId: ARTIFACT,
        configuration: { isBlocking: over.isBlocking ?? true, isEnabled: true, settings: over.settings ?? {}, type: { displayName: "Policy", id: type } },
        context: over.context ?? null,
        evaluationId: EVALUATION,
        status,
    };
};
const reported = (id: number, genre: string, name: string, state: string, over: Record<string, unknown> = {}) => {
    return { context: { genre, name }, id, state, targetUrl: "https://ci.example/1", ...over };
};
const routes = {
    [`${PULL}/iterations`]: listed({ id: 1, sourceRefCommit: { commitId: BASE } }, { id: 2, sourceRefCommit: { commitId: HEAD } }),
    [ON_COMMIT]: listed(),
    [ON_PULL]: listed(),
    [POLICIES]: listed(),
    [PULL]: pull(),
};

describe("the checks", () => {
    it("lists what the policies run, required as the branch says, and what else was reported on the head", async () => {
        const { request, sent } = organization({
            ...routes,
            [ON_COMMIT]: listed(
                reported(1, "continuous-integration", "build/validate", "succeeded", { targetUrl: "vstfs:///Build/Build/41" }),
                reported(2, "continuous-integration", "build/nightly", "failed", { targetUrl: "vstfs:///Build/Build/42" }),
            ),
            [ON_PULL]: listed(
                reported(3, "security", "scan", "failed", { iterationId: 2 }),
                reported(4, "lint", "style", "pending", { iterationId: 1 }),
                reported(5, "lint", "words", "failed"),
                reported(6, "lint", "words", "notApplicable"),
            ),
            [POLICIES]: listed(
                evaluation(BUILD, "approved", { context: { buildId: 41 }, settings: { displayName: "Validate" } }),
                evaluation(STATUS, "queued", { isBlocking: false, settings: { statusGenre: "Security", statusName: "scan" } }),
                evaluation(REVIEWERS, "queued"),
            ),
        });

        await expect(driver.listChecks(request, REF, HEAD)).resolves.toEqual({
            checks: [
                { id: `policy:${EVALUATION}`, name: "Validate", required: true, state: "success", url: buildPage(41) },
                { id: null, name: "scan", required: false, state: "pending", url: null },
                { id: null, name: "lint/words", required: false, state: "neutral", url: null },
                { id: "build:42", name: "build/nightly", required: false, state: "failure", url: buildPage(42) },
            ],
            required: { complete: true, patterns: [] },
            total: 4,
        });
        expect(sent.find((entry) => entry.path === POLICIES)?.query).toMatchObject({ "api-version": "7.1-preview.1", artifactId: ARTIFACT });
    });

    it("cannot say what is required when the policies are withheld, and says so", async () => {
        const { request } = organization({ ...routes, [ON_COMMIT]: listed(reported(1, "", "ci", "failed")), [POLICIES]: refusal(403, "no") });

        await expect(driver.listChecks(request, REF, HEAD)).resolves.toMatchObject({ checks: [{ name: "ci", required: null }], required: { complete: false } });
    });

    it("does not pass a sign-in problem off as withheld policies", async () => {
        const { request } = organization({ ...routes, [POLICIES]: refusal(401, "no") });

        await expect(driver.listChecks(request, REF, HEAD)).rejects.toMatchObject({ status: 401 });
    });

    it("says nothing about a head the pull request has left", async () => {
        const { request } = organization(routes);

        await expect(driver.listChecks(request, REF, BASE)).rejects.toMatchObject({ status: 409 });
    });

    it("waits while the host still judges the push before, whose policies are no result of this one", async () => {
        const pushed = "d".repeat(40);
        const { request, sent } = organization({ ...routes, [`${REPO}/refs`]: tip(pushed), [POLICIES]: listed(evaluation(BUILD, "approved")) });

        await expect(driver.listChecks(request, REF, pushed)).resolves.toMatchObject({ checks: [{ required: true, state: "pending" }], total: 1 });
        await expect(driver.listRunsAwaitingApproval?.(request, REF, pushed)).resolves.toEqual([]);
        expect(sent.some((entry) => entry.path === POLICIES)).toBe(false);
    });

    it("reads policies past the first page, and marks a long list as cut", async () => {
        const many = Array.from({ length: 100 }, () => evaluation(BUILD, "approved"));
        const { request, sent } = organization({ ...routes, [POLICIES]: [listed(...many), listed(evaluation(BUILD, "rejected"))] });
        const summary = await driver.listChecks(request, REF, HEAD);

        expect(summary.checks).toHaveLength(100);
        expect(summary.total).toBe(101);
        expect(sent.filter((entry) => entry.path === POLICIES).map((entry) => entry.query["$skip"])).toEqual(["0", "100"]);
    });
});

describe("running a check again", () => {
    const ONE = `${POLICIES}/${EVALUATION}`;
    const build = { id: 42, repository: { id: REPO_ID.toUpperCase() }, sourceBranch: "refs/pull/7/merge" };

    it("queues a policy's build, and the failed jobs of any other", async () => {
        const { request, writes } = organization({
            ...routes,
            [`${BUILDS}/42`]: build,
            [`PATCH ${BUILDS}/42`]: build,
            [`PATCH ${ONE}`]: evaluation(BUILD, "queued"),
            [ONE]: evaluation(BUILD, "rejected"),
        });

        await driver.rerunCheck(request, REF, `policy:${EVALUATION}`);
        await driver.rerunCheck(request, REF, "build:42");
        expect(writes().map((entry) => [entry.path, entry.query["retry"]])).toEqual([
            [ONE, undefined],
            [`${BUILDS}/42`, "true"],
        ]);
    });

    it.each([
        ["another pull request's policy", `policy:${EVALUATION}`, { [ONE]: { ...evaluation(BUILD, "rejected"), artifactId: `${ARTIFACT}1` } }],
        ["a policy nothing runs for", `policy:${EVALUATION}`, { [ONE]: evaluation(REVIEWERS, "rejected") }],
        ["another repository's build", "build:42", { [`${BUILDS}/42`]: { ...build, repository: { id: "other" } } }],
        ["another pull request's build", "build:42", { [`${BUILDS}/42`]: { ...build, sourceBranch: "refs/pull/77/merge" } }],
        ["a build of another branch", "build:42", { [`${BUILDS}/42`]: { ...build, sourceBranch: "refs/heads/main", sourceVersion: BASE } }],
        ["a path", "build:42/../41", {}],
        ["nothing it knows", "42", {}],
    ])("refuses %s", async (_name, id, over) => {
        const { request, writes } = organization({ ...routes, ...over });

        await expect(driver.rerunCheck(request, REF, id)).rejects.toMatchObject({ status: 404 });
        expect(writes()).toEqual([]);
    });

    it("passes on why the host refused", async () => {
        const { request } = organization({
            ...routes,
            [`PATCH ${ONE}`]: refusal(403, "You need permission to queue builds."),
            [ONE]: evaluation(BUILD, "rejected"),
        });

        await expect(driver.rerunCheck(request, REF, `policy:${EVALUATION}`)).rejects.toMatchObject({
            detail: "You need permission to queue builds.",
            status: 422,
        });
    });
});

describe("builds that wait for someone", () => {
    const ONE = `${POLICIES}/${EVALUATION}`;
    const byHand = evaluation(BUILD, "queued", { settings: { displayName: "Slow tests", manualQueueOnly: true } });

    it("lists the ones only a person starts, and starts one", async () => {
        const { request, writes } = organization({
            ...routes,
            [`PATCH ${ONE}`]: byHand,
            [ONE]: byHand,
            [POLICIES]: listed(
                byHand,
                evaluation(BUILD, "queued"),
                evaluation(BUILD, "queued", { context: { buildId: 5 }, settings: { manualQueueOnly: true } }),
                evaluation(BUILD, "queued", { context: { buildId: 4, isExpired: true }, settings: { displayName: "Expired" } }),
                evaluation(REVIEWERS, "queued"),
            ),
        });

        await expect(driver.listRunsAwaitingApproval?.(request, REF, HEAD)).resolves.toMatchObject([
            { id: EVALUATION, name: "Slow tests" },
            { name: "Expired" },
        ]);
        await driver.approveRun?.(request, REF, EVALUATION);
        expect(writes().map((entry) => entry.path)).toEqual([ONE]);
    });

    it("does not start one that has been started meanwhile", async () => {
        const { request, writes } = organization({ ...routes, [ONE]: evaluation(BUILD, "running", { settings: { manualQueueOnly: true } }) });

        await expect(driver.approveRun?.(request, REF, EVALUATION)).rejects.toMatchObject({ status: 409 });
        expect(writes()).toEqual([]);
    });
});

describe("why a check failed", () => {
    const record = (id: number, type: string, finishTime: string, over: Record<string, unknown> = {}) => {
        return {
            finishTime,
            issues: [{ message: `step ${String(id)} broke`, type: "error" }],
            log: { id },
            name: `step ${String(id)}`,
            result: "failed",
            type,
            ...over,
        };
    };
    const logRoutes = (records: unknown[], log: unknown) => {
        return {
            ...routes,
            [`${BUILDS}/42/logs/3`]: log,
            [`${BUILDS}/42/timeline`]: { records },
            [`${BUILDS}/42`]: { id: 42, repository: { id: REPO_ID }, sourceVersion: HEAD },
        };
    };
    const records = [
        record(9, "Job", "2026-12-02T10:09:00Z"),
        record(5, "Task", "2026-12-02T10:05:00Z"),
        record(3, "Task", "2026-12-02T10:03:00Z"),
        record(1, "Task", "", { result: "succeeded" }),
    ];

    it("reads the log of the step that failed first, around its error", async () => {
        const text = `${"2026-12-02T10:03:00.0000000Z fine\n".repeat(200)}2026-12-02T10:03:00.0000000Z ##[error]Tests failed\n`;
        const { request, sent } = organization(logRoutes(records, new Response(text, { headers: { "content-type": "text/plain" } })));
        const log = await driver.readCheckLog(request, REF, "build:42", 4000);

        expect(log).toMatchObject({ source: "job_log", truncated: true });
        expect(log.excerpt).toContain("fine\n##[error]Tests failed");
        expect(log.excerpt.length).toBeLessThan(4000);
        expect(sent.at(-1)?.query).toMatchObject({ $format: "text" });
    });

    it("falls back to the errors the host noted, and to nothing", async () => {
        const noted = organization(logRoutes(records, new Response("", { headers: { "content-type": "text/plain" } })));

        await expect(driver.readCheckLog(noted.request, REF, "build:42", 4000)).resolves.toMatchObject({
            excerpt: "step 3 broke\nstep 5 broke\nstep 9 broke",
            source: "check_output",
        });

        const waiting = organization({ ...routes, [`${POLICIES}/${EVALUATION}`]: evaluation(BUILD, "queued") });

        await expect(driver.readCheckLog(waiting.request, REF, `policy:${EVALUATION}`, 4000)).resolves.toEqual({
            excerpt: "",
            source: "none",
            truncated: false,
        });
    });

    it("tells a log it may not see from one that is not there", async () => {
        const { request } = organization(logRoutes(records, refusal(403, "no")));

        await expect(driver.readCheckLog(request, REF, "build:42", 4000)).resolves.toMatchObject({ refused: true, source: "none" });
    });
});
