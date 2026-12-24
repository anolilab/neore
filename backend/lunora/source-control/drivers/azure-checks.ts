/**
 * The checks of an Azure DevOps pull request: the policies something runs for (a build, an outside status), then what was reported on
 * its head commit and on the pull request itself. A pipeline reports its runs as commit statuses that name the build, so those can be
 * run again and their log read; any other status is only shown.
 *
 * An id says what it names: `policy:<evaluation>` or `build:<number>`.
 */
import z from "zod/v4";

import { FETCH_TIMEOUT_LONG_MS, FETCH_TIMEOUT_MS } from "../../lib/fetch-timeout";
import { excerptLog, excerptRead, readTail } from "../check-log";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import type { CheckLog, CheckRun, CheckState, CheckSummary, PullRequestRef, RunAwaitingApproval } from "../types";
import type { AzureContext, Pull } from "./azure-context";
import { GUID, headOf, requireSha, sameId, withReason } from "./azure-context";
import type { AzurePolicies, Evaluation } from "./azure-policies";
import { isAutomated, isPolicy } from "./azure-policies";

const CHECKS_PAGE_SIZE = 100;
const BUILD_ID = /^[1-9]\d{0,9}$/u;
/** A status a pipeline reported: its link is the build's own name, not a page. */
const BUILD_TARGET = /^vstfs:\/\/\/Build\/Build\/([1-9]\d{0,9})$/iu;
const PIPELINE_GENRES: ReadonlySet<string> = new Set(["continuous-deployment/release", "continuous-integration"]);

const POLICY_STATES: Record<string, CheckState> = { approved: "success", broken: "failure", rejected: "failure" };
const STATUS_STATES: Record<string, CheckState> = { error: "failure", failed: "failure", notApplicable: "neutral", succeeded: "success" };

const statusSchema = z.object({
    context: z.object({ genre: z.string().nullish(), name: z.string() }),
    id: z.int(),
    /** The push it was reported for, on a status of the pull request itself. */
    iterationId: z.int().nullish(),
    state: z.string().nullish(),
    targetUrl: z.string().nullish(),
});

type Status = z.infer<typeof statusSchema>;

const buildSchema = z.object({ id: z.int(), repository: z.object({ id: z.string().nullish() }).nullish() });

const recordSchema = z.object({
    finishTime: z.string().nullish(),
    issues: z.array(z.object({ message: z.string().nullish(), type: z.string().nullish() })).nullish(),
    log: z.object({ id: z.int() }).nullish(),
    name: z.string().nullish(),
    result: z.string().nullish(),
    type: z.string().nullish(),
});

const NO_LOG: CheckLog = { excerpt: "", source: "none", truncated: false };

const buildOf = (evaluation: Evaluation): number | null => {
    const id = evaluation.context?.["buildId"];

    return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
};

const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The policy's own name, else the pipeline's, else what kind of policy it is. */
const nameOf = ({ configuration, context }: Evaluation): string =>
    textOf(configuration.settings?.["displayName"]) ||
    textOf(configuration.settings?.["defaultDisplayName"]) ||
    textOf(context?.["buildDefinitionName"]) ||
    textOf(configuration.settings?.["statusName"]) ||
    configuration.type.displayName ||
    "Policy";

/** Which status a status policy waits for, in the form {@link statusKey} gives one. */
const awaitedStatusOf = ({ configuration }: Evaluation): string | null =>
    isPolicy(configuration, "status")
        ? `${textOf(configuration.settings?.["statusGenre"])}/${textOf(configuration.settings?.["statusName"])}`.toLowerCase()
        : null;

const statusKey = ({ context }: Status): string => `${context.genre ?? ""}/${context.name}`.toLowerCase();

/** A build that waits for a person: the policy says it is only started by hand, or its last result no longer counts. */
const waitsForPerson = (evaluation: Evaluation): boolean =>
    isPolicy(evaluation.configuration, "build") &&
    evaluation.status === "queued" &&
    ((evaluation.configuration.settings?.["manualQueueOnly"] === true && buildOf(evaluation) === null) || evaluation.context?.["isExpired"] === true);

export const createCheckCalls = (context: AzureContext, policies: AzurePolicies) => {
    /** Policies are judged for the pull request as it is now, so they say nothing about an earlier head. */
    const readPullAt = async (request: HostRequest, ref: PullRequestRef, headSha: string): Promise<Pull> => {
        const pull = await context.readPull(request, ref);

        if (headOf(pull) !== requireSha(headSha)) {
            throw new HostApiError("The pull request moved on from that commit", 409);
        }

        return pull;
    };

    /** The newest status of each name on the pull request itself; one reported for an earlier push no longer counts. */
    const listPullStatuses = async (request: HostRequest, ref: PullRequestRef): Promise<Status[]> => {
        const [statuses, iterations] = await Promise.all([
            context.list(request, `${context.pullPath(ref)}/statuses`, statusSchema),
            context.readIterations(request, ref),
        ]);
        const newest = new Map<string, Status>();

        for (const status of statuses) {
            const isCurrent = status.iterationId == null || status.iterationId === iterations.at(-1)?.id;

            if (isCurrent && status.id > (newest.get(statusKey(status))?.id ?? 0)) {
                newest.set(statusKey(status), status);
            }
        }

        return [...newest.values()];
    };

    /** The evaluations, or `null` when this account may not see them: then nobody can say which checks are required. */
    const visibleEvaluations = async (request: HostRequest, pull: Pull): Promise<Evaluation[] | null> => {
        try {
            return await policies.listEvaluations(request, pull);
        } catch (error) {
            if (error instanceof HostApiError && !error.rateLimited && [403, 404].includes(error.status)) {
                return null;
            }

            throw error;
        }
    };

    const listChecks = async (request: HostRequest, ref: PullRequestRef, headSha: string, maxPages = 1): Promise<CheckSummary> => {
        const pull = await readPullAt(request, ref, headSha);
        const { name: project } = pull.repository.project;
        const [evaluations, reported, onPull] = await Promise.all([
            visibleEvaluations(request, pull),
            context.list(request, `${context.repoPath(ref.repository)}/commits/${headSha}/statuses`, statusSchema, {
                query: { latestOnly: "true", top: 1000 },
            }),
            listPullStatuses(request, ref),
        ]);
        const automated = (evaluations ?? []).filter((evaluation) => isAutomated(evaluation.configuration));
        const builds = new Set(automated.map((evaluation) => buildOf(evaluation)));
        const awaited = new Set(automated.map((evaluation) => awaitedStatusOf(evaluation)));
        const checks: CheckRun[] = automated.map((evaluation) => {
            const buildId = buildOf(evaluation);

            return {
                // Only a build is run again; an outside status is reported by whoever owns it.
                id: isPolicy(evaluation.configuration, "build") ? `policy:${evaluation.evaluationId}` : null,
                name: nameOf(evaluation),
                required: evaluation.configuration.isBlocking,
                state: POLICY_STATES[evaluation.status] ?? "pending",
                url: buildId === null ? null : context.buildUrl(project, buildId),
            };
        });

        for (const status of [...onPull, ...reported]) {
            const target = BUILD_TARGET.exec(status.targetUrl ?? "")?.[1];
            const buildId = target === undefined ? null : Number(target);
            const { genre, name } = status.context;

            // The policy that waits for this status, or ran this build, is listed already.
            if (awaited.has(statusKey(status)) || (buildId !== null && builds.has(buildId))) {
                continue;
            }

            checks.push({
                id: buildId === null ? null : `build:${String(buildId)}`,
                name: genre == null || genre === "" || PIPELINE_GENRES.has(genre) ? name : `${genre}/${name}`,
                required: evaluations === null ? null : false,
                state: STATUS_STATES[status.state ?? ""] ?? "pending",
                // Any other link is the reporting system's own, not a page of this host: it is not kept.
                url: buildId === null ? null : context.buildUrl(project, buildId),
            });
        }

        return {
            checks: checks.slice(0, CHECKS_PAGE_SIZE * maxPages),
            required: { complete: evaluations !== null, patterns: [] },
            total: checks.length,
        };
    };

    const readOwnEvaluation = async (request: HostRequest, pull: Pull, evaluationId: string): Promise<Evaluation> => {
        const evaluation = GUID.test(evaluationId) ? await policies.readEvaluation(request, pull, evaluationId) : null;

        if (evaluation === null || !isPolicy(evaluation.configuration, "build")) {
            throw new HostApiError("Not a build of this pull request", 404);
        }

        return evaluation;
    };

    /** A build by number, only when it built this repository. */
    const requireOwnBuild = async (request: HostRequest, pull: Pull, buildId: string, timeoutMs?: number): Promise<string> => {
        if (!BUILD_ID.test(buildId)) {
            throw new HostApiError("Not a check id", 404);
        }

        const path = `${context.projectPath(pull.repository.project.id)}/build/builds/${buildId}`;
        const build = await context.read(request, path, buildSchema, { timeoutMs });

        if (!sameId(build.repository?.id ?? undefined, pull.repository.id)) {
            throw new HostApiError("Not a build of this repository", 404);
        }

        return path;
    };

    const splitId = (checkId: string): { id: string; kind: string } => {
        const colon = checkId.indexOf(":");

        return { id: checkId.slice(colon + 1), kind: checkId.slice(0, Math.max(0, colon)) };
    };

    /** The step that failed first: what fails after it is mostly its consequence. */
    const readBuildLog = async (request: HostRequest, buildPath: string, maxChars: number, left: () => number): Promise<CheckLog> => {
        const { records } = await context.read(request, `${buildPath}/timeline`, z.object({ records: z.array(recordSchema).nullish() }), {
            timeoutMs: Math.min(left(), FETCH_TIMEOUT_MS),
        });
        const failed = (records ?? [])
            .filter((record) => record.result === "failed")
            .toSorted((first, second) => (first.finishTime ?? "").localeCompare(second.finishTime ?? ""));
        const step = failed.find((record) => record.type === "Task" && record.log != null) ?? failed.find((record) => record.log != null);

        if (step?.log != null) {
            const response = await context.ask(request, `${buildPath}/logs/${String(step.log.id)}`, { query: { $format: "text" }, timeoutMs: left() });
            const text = await readTail(response).catch(() => {
                throw new HostApiError("The log could not be read", 0);
            });
            const log = excerptRead(text, maxChars);

            if (log.excerpt !== "") {
                return log;
            }
        }

        const messages = failed.flatMap((record) =>
            (record.issues ?? []).flatMap((issue) => (issue.type === "error" && issue.message != null ? [issue.message] : [])),
        );

        return messages.length === 0 ? NO_LOG : { ...excerptLog([...new Set(messages)].join("\n"), maxChars), source: "check_output" };
    };

    return {
        approveRun: async (request: HostRequest, ref: PullRequestRef, runId: string): Promise<void> => {
            const pull = await context.readPull(request, ref);

            // It may have been started, or settled, since it was listed.
            if (!waitsForPerson(await readOwnEvaluation(request, pull, runId))) {
                throw new HostApiError("The build is not waiting", 409, false, { detail: "This build is no longer waiting to be started." });
            }

            await withReason(async () => {
                await policies.requeue(request, pull, runId);
            });
        },
        listChecks,
        listRunsAwaitingApproval: async (request: HostRequest, ref: PullRequestRef, headSha: string): Promise<RunAwaitingApproval[]> => {
            const pull = await readPullAt(request, ref, headSha);
            const evaluations = await policies.listEvaluations(request, pull);

            return evaluations
                .filter((evaluation) => waitsForPerson(evaluation))
                .map((evaluation) => {
                    return { id: evaluation.evaluationId, name: nameOf(evaluation), url: context.pullRequestUrl(ref) };
                });
        },
        readCheckLog: async (
            request: HostRequest,
            ref: PullRequestRef,
            checkId: string,
            maxChars: number,
            timeoutMs: number = FETCH_TIMEOUT_LONG_MS,
        ): Promise<CheckLog> => {
            // The caller's time covers every request of this read, not the download alone.
            const deadline = Date.now() + timeoutMs;
            const left = (): number => Math.max(1, deadline - Date.now());
            const { id, kind } = splitId(checkId);
            const pull = await context.readPull(request, ref);
            const buildId = kind === "policy" ? buildOf(await readOwnEvaluation(request, pull, id)) : id;

            if (buildId === null) {
                return NO_LOG;
            }

            try {
                const path = await requireOwnBuild(request, pull, String(buildId), Math.min(left(), FETCH_TIMEOUT_MS));

                return await readBuildLog(request, path, maxChars, left);
            } catch (error) {
                // A log this account may not see is one that may exist: unavailable, not absent.
                if (error instanceof HostApiError && error.status === 403 && !error.rateLimited) {
                    return { ...NO_LOG, refused: true };
                }

                throw error;
            }
        },
        rerunCheck: async (request: HostRequest, ref: PullRequestRef, checkId: string): Promise<void> => {
            const { id, kind } = splitId(checkId);

            if (kind !== "build" && kind !== "policy") {
                throw new HostApiError("Not a check id", 404);
            }

            const pull = await context.readPull(request, ref);

            if (kind === "policy") {
                await readOwnEvaluation(request, pull, id);
                await withReason(async () => {
                    await policies.requeue(request, pull, id);
                });

                return;
            }

            const path = await requireOwnBuild(request, pull, id);

            // Runs what failed of the build again, under the same number.
            await withReason(async () => {
                await context.write(request, path, buildSchema, "request to run a check", { json: {}, method: "PATCH", query: { retry: "true" } });
            });
        },
    };
};
