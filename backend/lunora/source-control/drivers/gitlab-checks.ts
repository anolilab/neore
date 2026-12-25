/**
 * The jobs of a merge request's pipeline: each is a check of its own, with its log, a retry, and the ones that wait for a person.
 * A pipeline may live in the fork a merge request comes from, so a job is named by its project and its id, and every call on one
 * first makes sure that the project is one of the merge request's two.
 */
import z from "zod/v4";

import { FETCH_TIMEOUT_LONG_MS } from "../../lib/fetch-timeout";
import { excerptRead, readTail } from "../check-log";
import type { HostDriver } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { discard, parse, readJson } from "../response";
import type { CheckLog, CheckRun, CheckState, CheckSummary, PullRequestRef, RunAwaitingApproval } from "../types";
import type { GitlabHost, MergeRequest } from "./gitlab-host";
import { byId, GITLAB_PAGE_SIZE, hasNextPage, headOf, readable, readList, readWritten, refused, totalOf, unconfirmed } from "./gitlab-host";
import { toMs } from "./shared";

/** Child pipelines (and theirs) whose jobs one read lists; past them, a child shows as one check. */
const MAX_CHILD_PIPELINES = 10;
/** Job pages past each first one that the search for waiting jobs reads. */
const HELD_JOB_PAGES = 3;
/** A push whose pipeline is not there this long after it gets none: no job's rules matched it. */
const PIPELINE_WAIT_MS = 10 * 60 * 1000;

const headPipelineSchema = z.object({ mergeRequest: z.object({ headPipeline: z.object({ id: z.string() }).nullable() }).nullable() });

const HEAD_PIPELINE_QUERY = `query ($id: MergeRequestID!) { mergeRequest(id: $id) { headPipeline { id } } }`;
/** The manual jobs of a pipeline, and of the ones it starts, with the environment each deploys to. */
const HELD_JOBS = "jobs(statuses: [MANUAL], first: 100) { nodes { id expandedEnvironmentName } }";
const HELD_JOBS_QUERY = `query ($id: MergeRequestID!) {
  mergeRequest(id: $id) { headPipeline { ${HELD_JOBS} downstream(first: ${String(MAX_CHILD_PIPELINES)}) { nodes { ${HELD_JOBS} } } } }
}`;
const MAY_RUN_QUERY = `query ($id: MergeRequestID!) { mergeRequest(id: $id) { targetProject { userPermissions { createPipeline } } } }`;

const heldJobsSchema = z.object({
    jobs: z.object({ nodes: z.array(z.object({ expandedEnvironmentName: z.string().nullable(), id: z.string() })) }).nullable(),
});
const heldPipelineSchema = z.object({
    mergeRequest: z
        .object({ headPipeline: heldJobsSchema.extend({ downstream: z.object({ nodes: z.array(heldJobsSchema) }).nullable() }).nullable() })
        .nullable(),
});

const mayRunSchema = z.object({
    mergeRequest: z.object({ targetProject: z.object({ userPermissions: z.object({ createPipeline: z.boolean() }) }) }).nullable(),
});

/** The job states that are over or need no waiting for; every other state is on its way. */
const CHECK_STATES: Record<string, CheckState> = {
    canceled: "cancelled",
    canceling: "cancelled",
    failed: "failure",
    // Waits for a person to start it, and holds nothing up; one that does is told apart in `jobStateOf`.
    manual: "neutral",
    skipped: "skipped",
    success: "success",
};

const checkStateOf = (status: string): CheckState => CHECK_STATES[status] ?? "pending";

/** A manual job that may not be left out holds its pipeline until a person starts it. */
const isHeld = (job: { allow_failure?: boolean; status: string }): boolean => job.status === "manual" && job.allow_failure !== true;

const jobStateOf = (job: { allow_failure?: boolean; status: string }): CheckState => (isHeld(job) ? "pending" : checkStateOf(job.status));

const jobSchema = z.object({
    allow_failure: z.boolean().optional(),
    finished_at: z.string().nullable().optional(),
    id: z.int(),
    name: z.string(),
    stage: z.string().optional(),
    status: z.string(),
    web_url: z.string().nullable().optional(),
});

const bridgeSchema = jobSchema.extend({
    downstream_pipeline: z.object({ id: z.int(), project_id: z.int().optional(), status: z.string().optional() }).nullable().optional(),
});

interface Pipeline {
    id: number;
    project: number;
}

/** One read of a pipeline and those it starts: what it may still ask for (child pipelines, job pages past each first one), and what waits. */
interface PipelineWalk {
    children: number;
    /** When the newest of the jobs met finished; 0 while none did. */
    finishedAt: number;
    /** The jobs met that hold their pipeline until a person starts them. */
    held: RunAwaitingApproval[];
    pages: number;
}

interface Checks {
    checks: CheckRun[];
    total: number;
}

/** What `listChecks` names a job by: its project and its id. */
const JOB_ID = /^(?<project>\d{1,20})\/(?<job>\d{1,20})$/u;
/** The pipeline a fork's merge request has yet to get here, by the commit it would run. */
const FORK_RUN_ID = /^fork:(?<sha>[0-9a-f]{40,64})$/u;

// Only a maintainer sees the setting for forks.
const forkSettingsSchema = z.object({
    builds_access_level: z.string().optional(),
    ci_allow_fork_pipelines_to_run_in_parent_project: z.boolean().nullable().optional(),
});
const pipelineSchema = z.object({ project_id: z.int(), sha: z.string() });
const startedSchema = z.object({ id: z.int(), project_id: z.int() });
const versionsSchema = z.array(z.object({ created_at: z.string(), head_commit_sha: z.string() }));

/** How GitLab's log marks the start and end of a collapsible section, and the stream each timestamped line came from. */
const SECTION_MARKER = /section_(?:start|end):\d+:[\w.-]+(?:\[[^\]\r\n]*\])?\r/gu;
const STREAM_MARKER = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) \d{2}[EO][+ ]?/gmu;

const NO_LOG: CheckLog = { excerpt: "", source: "none", truncated: false };

type GitlabChecks = Required<Pick<HostDriver, "approveRun" | "listChecks" | "listRunsAwaitingApproval" | "readCheckLog" | "rerunCheck">>;

export const gitlabChecks = (host: GitlabHost): GitlabChecks => {
    /** The jobs of one pipeline, a page and what the walk has left, and how many it has. */
    const listJobs = async (request: HostRequest, pipeline: Pipeline, prefix: string, walk: PipelineWalk): Promise<Checks> => {
        const checks: CheckRun[] = [];

        for (let page = 1; ; page += 1) {
            const response = await request(`${host.api}/projects/${String(pipeline.project)}/pipelines/${String(pipeline.id)}/jobs`, {
                query: { page, per_page: GITLAB_PAGE_SIZE },
            });
            const rows = await readList(response);

            for (const job of readable(jobSchema, rows)) {
                // A job of a fork's pipeline lives in the fork, so the id names the project too.
                const run = { id: `${String(pipeline.project)}/${String(job.id)}`, name: `${prefix}${job.name}`, url: host.webUrl(job.web_url) };

                checks.push({ ...run, required: job.allow_failure !== true, state: jobStateOf(job) });
                walk.finishedAt = Math.max(walk.finishedAt, toMs(job.finished_at));

                if (isHeld(job)) {
                    walk.held.push({ ...run, name: `Manual job "${run.name}"${job.stage === undefined ? "" : ` (stage ${job.stage})`}` });
                }
            }

            if (!hasNextPage(response) || walk.pages <= 0) {
                return { checks, total: totalOf(response, (page - 1) * GITLAB_PAGE_SIZE + rows.length) };
            }

            walk.pages -= 1;
        }
    };

    /**
     * A pipeline's jobs, and those of the pipelines it starts: a child's own jobs, and its children's, stand in for the job that
     * started it. A child in another project, past the walk's limit, or with no jobs of its own (its file was refused) is that one job.
     */
    const listPipeline = async (request: HostRequest, pipeline: Pipeline, prefix: string, walk: PipelineWalk): Promise<Checks> => {
        const { checks, total: jobs } = await listJobs(request, pipeline, prefix, walk);
        const response = await request(`${host.api}/projects/${String(pipeline.project)}/pipelines/${String(pipeline.id)}/bridges`, {
            query: { per_page: GITLAB_PAGE_SIZE },
        });
        const rows = await readList(response);
        let total = jobs + totalOf(response, rows.length);

        for (const bridge of readable(bridgeSchema, rows)) {
            const name = `${prefix}${bridge.name}`;
            const child = bridge.downstream_pipeline;
            const heldBefore = walk.held.length;
            let inner: Checks = { checks: [], total: 0 };

            if (child?.project_id === pipeline.project && walk.children > 0) {
                walk.children -= 1;
                inner = await listPipeline(request, { id: child.id, project: pipeline.project }, `${name} / `, walk);
            }

            if (inner.checks.length === 0) {
                checks.push({ id: null, name, required: bridge.allow_failure !== true, state: jobStateOf(bridge), url: host.webUrl(bridge.web_url) });
            } else {
                // The starting job is done while its child is not: the pipeline does not wait for the child, so nothing in it is required.
                const holds = bridge.allow_failure !== true && (bridge.status !== "success" || child?.status === "success");

                if (!holds) {
                    walk.held.length = heldBefore;
                }

                checks.push(...inner.checks.map((check) => (holds ? check : { ...check, required: false })));
                total += inner.total - 1;
            }
        }

        return { checks, total };
    };

    /** The merge request's pipeline when it is the head's own. After a push, REST names the last commit's until the head has one; GraphQL does not. */
    const readHeadPipeline = async (request: HostRequest, mergeRequest: MergeRequest): Promise<NonNullable<MergeRequest["head_pipeline"]> | undefined> => {
        if (mergeRequest.head_pipeline == null) {
            return undefined;
        }

        const { mergeRequest: current } = await host.askGraphql(request, HEAD_PIPELINE_QUERY, byId(mergeRequest), headPipelineSchema);

        return current?.headPipeline?.id.split("/").at(-1) === String(mergeRequest.head_pipeline.id) ? mergeRequest.head_pipeline : undefined;
    };

    /** Whether a pipeline for the head may still come: it was pushed only a moment ago. */
    const mayStillGetPipeline = async (request: HostRequest, ref: PullRequestRef, headSha: string): Promise<boolean> => {
        const versions = parse(versionsSchema, await readJson(await request(`${host.mergeRequestPath(ref)}/versions`, { query: { per_page: 1 } })));
        const [newest] = versions;

        return newest?.head_commit_sha !== headSha || Date.now() - toMs(newest.created_at) < PIPELINE_WAIT_MS;
    };

    const listChecks = async (request: HostRequest, ref: PullRequestRef, headSha: string, maxPages = 1): Promise<CheckSummary> => {
        const mergeRequest = await host.readMergeRequest(request, ref);

        // The pipeline is the merge request's newest, so it says nothing about an earlier head.
        if (headOf(mergeRequest) !== headSha) {
            throw new HostApiError("The merge request moved on from that commit", 409);
        }

        const required = { complete: true, patterns: [] };

        // Counted but not listed: checks the user may not see are not "no checks".
        if (mergeRequest.head_pipeline === undefined) {
            return { checks: [], required, total: 1 };
        }

        if (mergeRequest.head_pipeline === null) {
            return { checks: [], required, total: 0 };
        }

        const whole = (state: CheckState, url: string | null): CheckRun => {
            return { id: null, name: "Pipeline", required: true, state, url };
        };
        const newest = await readHeadPipeline(request, mergeRequest);

        if (newest === undefined) {
            return (await mayStillGetPipeline(request, ref, headSha))
                ? { checks: [whole("pending", null)], required, total: 1 }
                : { checks: [], required, total: 0 };
        }

        // Nothing in it ran (`[skip ci]`, or only jobs a person may start), which is no result: skipped checks alone read as passed.
        if (newest.status === "skipped") {
            return { checks: [], required, total: 0 };
        }

        const walk: PipelineWalk = { children: MAX_CHILD_PIPELINES, finishedAt: 0, held: [], pages: maxPages - 1 };
        const { checks, total } = await listPipeline(request, { id: newest.id, project: newest.project_id }, "", walk);
        const finished = walk.finishedAt > 0 && { finishedAt: walk.finishedAt };
        const state = jobStateOf(newest);
        const counted = new Set(checks.filter((check) => check.required !== false).map((check) => check.state));
        const failed = state === "failure" || state === "cancelled";
        const accounted = failed ? counted.has("failure") || counted.has("cancelled") : state !== "pending" || counted.has("pending");
        const explained = checks.length > 0 && accounted;

        // The pipeline's own result, where the listed jobs do not account for it: a refused file, or jobs an outside CI reported.
        return explained
            ? { checks, ...finished, required, total }
            : { checks: [...checks, whole(state, host.webUrl(newest.web_url))], ...finished, required, total: total + 1 };
    };

    /** The path of a job `listChecks` named, once its project is known to be one of the merge request's two. */
    const jobPath = async (request: HostRequest, ref: PullRequestRef, checkId: string): Promise<string> => {
        const { job, project } = JOB_ID.exec(checkId)?.groups ?? {};

        if (job === undefined || project === undefined) {
            throw new HostApiError("Not a job id", 404);
        }

        const mergeRequest = await host.readMergeRequest(request, ref);

        if (Number(project) !== mergeRequest.target_project_id && Number(project) !== mergeRequest.source_project_id) {
            throw new HostApiError("That job is not of this merge request", 404);
        }

        return `${host.api}/projects/${project}/jobs/${job}`;
    };

    /**
     * Those of `held` that deploy nowhere, as far as GitLab says. Letting a run start is not the place to release something, so a job
     * with an environment is left out, and so is one nothing is known of: on a server that does not name environments here, all are.
     */
    const withoutDeployments = async (request: HostRequest, mergeRequest: MergeRequest, held: RunAwaitingApproval[]): Promise<RunAwaitingApproval[]> => {
        if (held.length === 0) {
            return [];
        }

        try {
            const { mergeRequest: found } = await host.askGraphql(request, HELD_JOBS_QUERY, byId(mergeRequest), heldPipelineSchema);
            const pipeline = found?.headPipeline;
            const jobs = [pipeline, ...(pipeline?.downstream?.nodes ?? [])].flatMap((entry) => entry?.jobs?.nodes ?? []);
            const harmless = new Set(jobs.filter((job) => job.expandedEnvironmentName === null).map((job) => job.id.split("/").at(-1)));

            return held.filter((run) => harmless.has(run.id.split("/").at(-1)));
        } catch (error) {
            // The server does not know the field.
            if (error instanceof HostApiError && error.status === 422) {
                return [];
            }

            throw error;
        }
    };

    /** The pipeline a fork's merge request may be given in this project: when it has none for its head and the person may start one. */
    const listForkRun = async (request: HostRequest, ref: PullRequestRef, mergeRequest: MergeRequest, headSha: string): Promise<RunAwaitingApproval[]> => {
        const target = mergeRequest.target_project_id;

        if (mergeRequest.source_project_id === target) {
            return [];
        }

        const [{ mergeRequest: found }, project, pipelines] = await Promise.all([
            host.askGraphql(request, MAY_RUN_QUERY, byId(mergeRequest), mayRunSchema),
            request(host.projectPath(ref.repository)).then(async (response) => parse(forkSettingsSchema, await readJson(response))),
            request(`${host.mergeRequestPath(ref)}/pipelines`, { query: { per_page: GITLAB_PAGE_SIZE } }).then(readList),
        ]);
        const mayRun =
            found?.targetProject.userPermissions.createPipeline === true &&
            project.builds_access_level !== "disabled" &&
            project.ci_allow_fork_pipelines_to_run_in_parent_project !== false;
        const hasRun = readable(pipelineSchema, pipelines).some((pipeline) => pipeline.project_id === target && pipeline.sha === headSha);

        return mayRun && !hasRun ? [{ id: `fork:${headSha}`, name: "Merge request pipeline", url: `${host.pullRequestUrl(ref)}/pipelines` }] : [];
    };

    const listRunsAwaitingApproval = async (request: HostRequest, ref: PullRequestRef, headSha: string): Promise<RunAwaitingApproval[]> => {
        const mergeRequest = await host.readMergeRequest(request, ref);

        if (mergeRequest.state !== "opened" || headOf(mergeRequest) !== headSha) {
            return [];
        }

        const pipeline = await readHeadPipeline(request, mergeRequest);
        const walk: PipelineWalk = { children: MAX_CHILD_PIPELINES, finishedAt: 0, held: [], pages: HELD_JOB_PAGES };

        if (pipeline !== undefined) {
            await listPipeline(request, { id: pipeline.id, project: pipeline.project_id }, "", walk);
        }

        // A merged-result pipeline runs a commit of its own, so only its project says that it is one of this project's.
        const isRunHere = pipeline?.project_id === mergeRequest.target_project_id;

        return [...(isRunHere ? [] : await listForkRun(request, ref, mergeRequest, headSha)), ...(await withoutDeployments(request, mergeRequest, walk.held))];
    };

    /** Starts a pipeline with a fork's code here. One that runs elsewhere, or a commit that arrived meanwhile, is stopped again. */
    const startForkPipeline = async (request: HostRequest, ref: PullRequestRef, headSha: string): Promise<void> => {
        const response = await host.write(request, `${host.mergeRequestPath(ref)}/pipelines`, { json: {}, method: "POST" });
        const started = await readWritten(response, startedSchema, "the new pipeline");
        const now = await host.readMergeRequest(request, ref).catch(() => {
            throw unconfirmed("The pipeline started, but its commit could not be checked");
        });

        // A setting only maintainers see can keep forks out of this project. GitLab then runs the pipeline in the fork, without a word.
        const isInFork = started.project_id !== now.target_project_id;

        if (!isInFork && headOf(now) === headSha) {
            return;
        }

        const pipeline = `${host.api}/projects/${String(started.project_id)}/pipelines/${String(started.id)}`;

        try {
            await discard(await host.write(request, `${pipeline}/cancel`, { json: {}, method: "POST" }));
        } catch {
            throw unconfirmed("The pipeline that started is not the one asked for, and it could not be stopped");
        }

        throw isInFork
            ? refused("This project does not run pipelines for forks. GitLab started one in the fork instead, which was stopped again.")
            : refused("A new commit arrived while the pipeline was starting, so the pipeline was stopped. Look at the new commit first.", 409);
    };

    return {
        approveRun: async (request, ref, runId) => {
            const fork = FORK_RUN_ID.exec(runId)?.groups?.["sha"];

            if (fork === undefined && !JOB_ID.test(runId)) {
                throw new HostApiError("Not a run id", 404);
            }

            const headSha = fork ?? headOf(await host.readMergeRequest(request, ref));
            const waiting = await listRunsAwaitingApproval(request, ref, headSha);

            if (waiting.every((run) => run.id !== runId)) {
                throw refused("That run no longer waits for anyone. Reload the merge request.", 409);
            }

            if (fork === undefined) {
                await discard(await host.write(request, `${await jobPath(request, ref, runId)}/play`, { json: {}, method: "POST" }));
            } else {
                await startForkPipeline(request, ref, fork);
            }
        },
        listChecks,
        listRunsAwaitingApproval,
        readCheckLog: async (request, ref, checkId, maxChars, timeoutMs = FETCH_TIMEOUT_LONG_MS) => {
            // One budget for the whole read, the lookup of the job included.
            const deadline = Date.now() + timeoutMs;
            const path = `${await jobPath(request, ref, checkId)}/trace`;
            let response: Response;

            try {
                response = await request(path, { redirect: "return", timeoutMs: Math.max(1, deadline - Date.now()) });
            } catch (error) {
                if (!(error instanceof HostApiError) || error.rateLimited || ![403, 404, 410].includes(error.status)) {
                    throw error;
                }

                // Refused is a log that may exist: unavailable, not absent.
                return error.status === 403 ? { ...NO_LOG, refused: true } : NO_LOG;
            }

            // GitLab serves a log itself. One that a server hands to another address is not fetched: the token must not go there, and
            // nothing says that the address is that server's own storage.
            if (response.status !== 200) {
                await discard(response);

                return { ...NO_LOG, refused: true };
            }

            const read = await readTail(response).catch(() => {
                throw new HostApiError("The log could not be read", 0);
            });
            const text = read.text.replaceAll(SECTION_MARKER, "").replaceAll(STREAM_MARKER, "$1 ");
            const log = excerptRead({ ...read, text }, maxChars);

            return log.excerpt === "" ? NO_LOG : log;
        },
        rerunCheck: async (request, ref, checkId) => {
            await discard(await host.write(request, `${await jobPath(request, ref, checkId)}/retry`, { json: {}, method: "POST" }));
        },
    };
};
