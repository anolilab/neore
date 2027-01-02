import { secretMatches } from "./auth";
import { JOB_ID_PATTERN } from "./constants";
import type { Env } from "./env";
import { parseJobSpec } from "./validate";

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

// The job's object lives in the EU jurisdiction, as the backend's own Durable Objects do (`.jurisdiction("eu")` in its schema).
// A jurisdiction is fixed when an object is first made, so this must not change once jobs exist. It does not place the
// container instance: see "Location" in the README.
const NO_LOCAL_JURISDICTIONS = /^Jurisdiction restrictions are not implemented in workerd\.$/u;

// The workerd of `wrangler dev` has no jurisdictions and throws. The plain namespace is used only for that error and only in
// development, the condition Lunora's client has for the backend. The deploy sets no `ENVIRONMENT`, so a deployed Worker
// rethrows and never drops the pin.
const jobNamespace = (env: Env): Env["ExtractionJob"] => {
    try {
        return env.ExtractionJob.jurisdiction("eu");
    } catch (error) {
        if (env.ENVIRONMENT !== "development" || !(error instanceof Error) || !NO_LOCAL_JURISDICTIONS.test(error.message.trim())) {
            throw error;
        }

        // eslint-disable-next-line no-console -- says in the dev log that the object is not pinned
        console.warn('[jurisdiction] jurisdiction("eu") is not implemented locally, so the job object is not pinned');

        return env.ExtractionJob;
    }
};

const jobObject = (env: Env, id: string) => jobNamespace(env).getByName(id);

const JOB_PATH = /^\/jobs\/([^/]+)$/u;

const createJob = async (request: Request, env: Env): Promise<Response> => {
    let body: unknown;

    try {
        body = await request.json();
    } catch {
        return json({ error: "A JSON body is expected" }, 400);
    }

    const parsed = parseJobSpec(body);

    if (!parsed.ok) {
        return json({ error: parsed.error }, 400);
    }

    const result = await jobObject(env, parsed.spec.jobId).begin(parsed.spec);

    if (result.status === "conflict") {
        return json({ error: "That job id belongs to another file", job: result.job }, 409);
    }

    return json(result.job, result.status === "created" ? 202 : 200);
};

// Not a valid job id (`JOB_ID_PATTERN` has no colon), so `POST /jobs` can never land on the probe's object.
const PLACEMENT_PROBE_NAME = "placement:probe";
const WORKERS_DEV_HOST = /\.workers\.dev$/u;

// Staging check of where the container really runs (README, "Location"). A fixed object, in the same EU jurisdiction as the jobs,
// so the answer is for the placement a job gets. The Worker has a public URL only while `DOCUMENT_JOBS_PROBE` is on.
const placement = async (env: Env): Promise<Response> => {
    try {
        return json(await jobObject(env, PLACEMENT_PROBE_NAME).probePlacement());
    } catch (error) {
        // eslint-disable-next-line no-console -- Workers Logs reads the console; the caller gets no detail
        console.warn("[placement] the probe failed", error instanceof Error ? error.message : error);

        return json({ error: "the probe failed" }, 502);
    }
};

// The front of the document container. Private: no route and no workers.dev URL (`workersDev: false`), and every call
// must carry the shared secret. Nothing here reads the document: it names a Durable Object per job and lets it run.
//
//   POST   /jobs      { jobId, key, fileId, mime, format, ocr }   202 with the job's status (200 when it already existed)
//   GET    /jobs/:id                                              the status
//   DELETE /jobs/:id                                              cancels the job
//   GET    /placement                                             where the container runs: { country, location, region, durableObjectId }
export const handle = async (request: Request, env: Env): Promise<Response> => {
    if (!(await secretMatches(request.headers.get("x-internal-secret"), env.INTERNAL_SECRET))) {
        return json({ error: "unauthorized" }, 401);
    }

    const { hostname, pathname } = new URL(request.url);

    // The public workers.dev URL (the staging probe) serves `GET /placement` and nothing else. Service-binding calls use another host.
    if (pathname !== "/placement" && WORKERS_DEV_HOST.test(hostname)) {
        return json({ error: "not found" }, 404);
    }

    if (pathname === "/placement") {
        return request.method === "GET" ? placement(env) : json({ error: "method not allowed" }, 405);
    }

    if (pathname === "/jobs") {
        return request.method === "POST" ? createJob(request, env) : json({ error: "method not allowed" }, 405);
    }

    const id = JOB_PATH.exec(pathname)?.[1];

    if (id === undefined || !JOB_ID_PATTERN.test(id)) {
        return json({ error: "not found" }, 404);
    }

    if (request.method !== "GET" && request.method !== "DELETE") {
        return json({ error: "method not allowed" }, 405);
    }

    const stub = jobObject(env, id);
    const job = await (request.method === "GET" ? stub.getStatus() : stub.cancelJob());

    return job === undefined ? json({ error: "not found" }, 404) : json(job);
};
