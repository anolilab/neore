import { describe, expect, it, vi } from "vitest";

import { secretMatches } from "./auth";
import type { Env } from "./env";
import type { JobSpec, JobStatus } from "./messages";
import { handle } from "./router";
import { resolveContainer } from "./transport";

const SECRET = "s3cret-value";
const spec: JobSpec = {
    fileId: "file-1",
    format: "markdown",
    jobId: "job-1",
    key: "agent-files/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/12345678-1234-1234-1234-123456789abc",
    mime: "application/pdf",
    ocr: false,
};
const status: JobStatus = { ...spec, pagesDone: 0, pagesTotal: 0, slicesDone: 0, startedAt: 1, state: "queued", updatedAt: 1 };

/** A namespace whose `getByName` hands out one fake object per name. */
const makeEnv = (overrides: Partial<Env> = {}) => {
    const objects = new Map<string, { begin: ReturnType<typeof vi.fn>; cancelJob: ReturnType<typeof vi.fn>; getStatus: ReturnType<typeof vi.fn> }>();
    const getByName = vi.fn((name: string) => {
        if (!objects.has(name)) {
            objects.set(name, {
                begin: vi.fn(() => Promise.resolve({ job: status, status: "created" })),
                cancelJob: vi.fn(() => Promise.resolve(undefined)),
                getStatus: vi.fn(() => Promise.resolve(undefined)),
            });
        }

        return objects.get(name);
    });
    const jurisdiction = vi.fn(() => ({ getByName }));
    const env = { ExtractionJob: { jurisdiction }, INTERNAL_SECRET: SECRET, ...overrides } as unknown as Env;

    return { env, getByName, jurisdiction, objects };
};

const call = (env: Env, path: string, init: RequestInit = {}, secret: string | null = SECRET): Promise<Response> =>
    handle(
        new Request(`https://jobs.internal${path}`, { ...init, headers: { ...(secret !== null && { "x-internal-secret": secret }), ...init.headers } }),
        env,
    );

const post = (body: unknown): RequestInit => ({ body: JSON.stringify(body), method: "POST" });

describe("auth", () => {
    it("refuses every route without the secret, with a wrong one, and when the Worker has none", async () => {
        const { env, getByName } = makeEnv();

        for (const [path, init] of [
            ["/jobs", post(spec)],
            ["/jobs/job-1", {}],
            ["/jobs/job-1", { method: "DELETE" }],
        ] as const) {
            expect((await call(env, path, init, null)).status).toBe(401);
            expect((await call(env, path, init, "wrong")).status).toBe(401);
            expect((await call(env, path, init, `${SECRET}x`)).status).toBe(401);
        }

        expect(getByName).not.toHaveBeenCalled();

        const open = makeEnv({ INTERNAL_SECRET: undefined });

        expect((await call(open.env, "/jobs/job-1", {}, "")).status).toBe(401);
        expect((await call(makeEnv({ INTERNAL_SECRET: "" }).env, "/jobs/job-1", {}, "")).status).toBe(401);
        expect(open.getByName).not.toHaveBeenCalled();
    });

    it("compares secrets by value", async () => {
        expect(await secretMatches("abc", "abc")).toBe(true);
        expect(await secretMatches("abc", "abd")).toBe(false);
        expect(await secretMatches("ab", "abc")).toBe(false);
        expect(await secretMatches(null, "abc")).toBe(false);
        expect(await secretMatches("", "")).toBe(false);
        expect(await secretMatches("abc", undefined)).toBe(false);
    });
});

describe("routes", () => {
    it("creates a job on its own object and answers 202, and 200 when it already existed", async () => {
        const { env, getByName, jurisdiction, objects } = makeEnv();

        const created = await call(env, "/jobs", post(spec));

        expect(created.status).toBe(202);
        expect(await created.json()).toMatchObject({ jobId: "job-1", state: "queued" });
        expect(getByName).toHaveBeenCalledWith("job-1");
        // The object is made in the EU jurisdiction, like the backend's own.
        expect(jurisdiction).toHaveBeenCalledWith("eu");
        expect(objects.get("job-1")?.begin).toHaveBeenCalledWith(spec);

        objects.get("job-1")?.begin.mockResolvedValueOnce({ job: status, status: "existing" });
        expect((await call(env, "/jobs", post(spec))).status).toBe(200);

        objects.get("job-1")?.begin.mockResolvedValueOnce({ job: status, status: "conflict" });
        expect((await call(env, "/jobs", post(spec))).status).toBe(409);
    });

    it("refuses a body that is not a job, before any object is named", async () => {
        const { env, getByName } = makeEnv();

        for (const bad of [
            "not json",
            { ...spec, jobId: "../x" },
            { ...spec, jobId: "a".repeat(65) },
            { ...spec, fileId: "a/b" },
            { ...spec, fileId: ".." },
            { ...spec, key: "" },
            { ...spec, key: "extracted/file-1/other.json" },
            { ...spec, key: "uploads/user-1/upload-1" },
            { ...spec, key: `agent-files/${"a".repeat(64)}/../x` },
            { ...spec, key: `agent-files/${"A".repeat(64)}` },
            { ...spec, mime: "pdf" },
            { ...spec, format: "html" },
            { ...spec, ocr: "yes" },
            null,
        ]) {
            const response = await call(env, "/jobs", { body: typeof bad === "string" ? bad : JSON.stringify(bad), method: "POST" });

            expect(response.status, JSON.stringify(bad)).toBe(400);
        }

        expect(getByName).not.toHaveBeenCalled();
    });

    it("takes both forms of the backend's stored-file key", async () => {
        const { env } = makeEnv();

        for (const key of [`agent-files/${"a".repeat(64)}`, `agent-files/${"0".repeat(64)}/12345678-1234-1234-1234-123456789abc`]) {
            expect((await call(env, "/jobs", post({ ...spec, key }))).status, key).toBe(202);
        }
    });

    it("answers the status of a job, and 404 for one that was never made", async () => {
        const { env, objects } = makeEnv();

        expect((await call(env, "/jobs/missing")).status).toBe(404);

        objects.get("job-1")?.getStatus.mockResolvedValueOnce(status);
        // The object is created by the first `getByName`: ask for it first.
        await call(env, "/jobs/job-1");
        objects.get("job-1")?.getStatus.mockResolvedValueOnce(status);

        const response = await call(env, "/jobs/job-1");

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ jobId: "job-1" });
    });

    it("cancels with DELETE", async () => {
        const { env, objects } = makeEnv();

        await call(env, "/jobs/job-1", { method: "DELETE" });
        objects.get("job-1")?.cancelJob.mockResolvedValueOnce({ ...status, reason: "cancelled", state: "cancelled" });

        const response = await call(env, "/jobs/job-1", { method: "DELETE" });

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ state: "cancelled" });
    });

    it("answers 404 and 405 for what it does not serve", async () => {
        const { env, getByName } = makeEnv();

        expect((await call(env, "/")).status).toBe(404);
        expect((await call(env, "/jobs/a/b")).status).toBe(404);
        expect((await call(env, "/jobs/%2e%2e")).status).toBe(404);
        expect((await call(env, "/jobs")).status).toBe(405);
        expect((await call(env, "/jobs/job-1", { method: "PUT" })).status).toBe(405);
        expect(getByName).not.toHaveBeenCalled();
    });
});

describe("the dev URL", () => {
    const hooks = () => ({
        destroy: vi.fn(() => Promise.resolve()),
        fetch: vi.fn(() => Promise.resolve(new Response("container"))),
        stop: vi.fn(() => Promise.resolve()),
    });

    it("forwards to the URL instead of the container, and starts and stops nothing", async () => {
        const direct = vi.fn(() => Promise.resolve(new Response("dev")));
        const own = hooks();
        const client = resolveContainer("http://localhost:18080", own, direct as never);

        expect(await (await client.fetch("/jobs/job-1/extract?parts=1&ocr=0", { method: "POST" })).text()).toBe("dev");
        expect(direct).toHaveBeenCalledWith("http://localhost:18080/jobs/job-1/extract?parts=1&ocr=0", { method: "POST" });

        await client.stop();
        await client.destroy();

        expect(own.fetch).not.toHaveBeenCalled();
        expect(own.stop).not.toHaveBeenCalled();
        expect(own.destroy).not.toHaveBeenCalled();
    });

    it("uses the object's container when no URL is set, or one that is not http", async () => {
        for (const developmentUrl of [undefined, "", "  ", "not a url", "file:///etc/passwd", "ftp://host"]) {
            const direct = vi.fn();
            const own = hooks();
            const client = resolveContainer(developmentUrl, own, direct as never);

            expect(await (await client.fetch("/jobs/job-1/parts/0", { method: "PUT" })).text()).toBe("container");
            expect(own.fetch).toHaveBeenCalledWith("http://container/jobs/job-1/parts/0", { method: "PUT" });
            expect(direct).not.toHaveBeenCalled();

            await client.stop();
            await client.destroy();

            expect(own.stop).toHaveBeenCalledOnce();
            expect(own.destroy).toHaveBeenCalledOnce();
        }
    });
});
