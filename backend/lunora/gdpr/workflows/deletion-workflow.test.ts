/**
 * The account deletion workflow's ordering and failure behaviour.
 *
 * The handler runs against a recording fake of the workflow context: `step.do`
 * runs its callback inline and `run` answers every batched step as exhausted,
 * so the trace is the exact sequence of durable steps and internal calls. Step
 * names are identifiers in the durable log, so the order and the names are what
 * these tests pin.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ROOT_SHARD_KEY } from "../../lib/shard-context";
import { SWEEP_STEP_MS } from "../owner-sweep";
import { accountDeletionWorkflowConfig } from "./deletion-workflow";

const USER = "user-1";
const SNAPSHOT_WAIT_ERROR = /snapshot-creates-in-flight/u;
const DELETION_INSTANCE_ID = /^deletion-request-1-[0-9a-f]{12}$/u;
const PARAMS = { requestId: "request-1", userEmail: "user@example.com", userId: USER };

type Entry = { args: Record<string, unknown>; dedupId?: string; kind: "run"; ref: string; shardKey?: string } | { kind: "step"; name: string };

let trace: Entry[];
let failOn: ((entry: Entry) => boolean) | undefined;
let answer: (ref: string, round: number, args: Record<string, unknown>) => unknown;
const rounds = new Map<string, number>();
/** The durations of the workflow's sleeps, in order: a test of a wait checks that the wait happened, and how long. */
const sleeps: string[] = [];

const refOf = (reference: unknown): string => (reference as { __lunoraRef: string }).__lunoraRef;

const workflowContext = () => {
    const run = async (reference: unknown, args: Record<string, unknown>, options?: { dedupId?: string; shardKey?: string }) => {
        const entry: Entry = { args, dedupId: options?.dedupId, kind: "run", ref: refOf(reference), shardKey: options?.shardKey };

        trace.push(entry);

        if (failOn?.(entry)) {
            throw new Error(`${entry.ref} failed`);
        }

        const round = (rounds.get(entry.ref) ?? 0) + 1;

        rounds.set(entry.ref, round);

        // The owner sweep reports the owner shards it fenced; the fake reports none unless a test says so.
        if (entry.ref === "gdpr_steps:erasePinsOnOwnerShards") {
            return { owners: [], resume: null, routes: 0, ...(answer(entry.ref, round, args) as object) };
        }

        // The walk over the chats is over at once unless a test says so.
        if (entry.ref === "agent_users:_deletePageForUserId") {
            return { isDone: true, messagesCursor: null, threadInProgress: null, threadsCursor: null, ...(answer(entry.ref, round, args) as object) };
        }

        return answer(entry.ref, round, args);
    };

    return {
        event: { instanceId: "instance-1" },
        params: PARAMS,
        run,
        step: {
            do: async (name: string, callback: () => Promise<unknown>) => {
                trace.push({ kind: "step", name });

                return await callback();
            },
            sleep: async (name: string, duration: string) => {
                sleeps.push(duration);
                trace.push({ kind: "step", name });
            },
        },
    };
};

const execute = async (): Promise<void> => {
    await accountDeletionWorkflowConfig.handler(workflowContext() as never);
};

const stepNames = (): string[] => trace.flatMap((entry) => (entry.kind === "step" ? [entry.name] : []));
const runs = (): Extract<Entry, { kind: "run" }>[] => trace.filter((entry): entry is Extract<Entry, { kind: "run" }> => entry.kind === "run");
const indexOfStep = (name: string): number => trace.findIndex((entry) => entry.kind === "step" && entry.name === name);
const indexOfRun = (ref: string): number => trace.findIndex((entry) => entry.kind === "run" && entry.ref === ref);
const completionIndex = (): number =>
    trace.findIndex((entry) => entry.kind === "run" && entry.ref === "gdpr_functions:updateRequestProgress" && entry.args["status"] === "completed");

beforeEach(() => {
    trace = [];
    failOn = undefined;
    rounds.clear();
    sleeps.length = 0;
    answer = () => {
        return { cursor: null, hasMore: false, owners: [] };
    };
});

describe("account deletion workflow: order", () => {
    it("asks the gateway to erase its rows for the user until it says complete, before the sessions and the ledger go, and fails the erasure when it cannot", async () => {
        const gateway = "gdpr_gateway_erasure:eraseUserGatewayPage";

        answer = (ref, round) => {
            return { cursor: null, hasMore: ref === gateway && round < 3 };
        };
        await execute();

        const calls = runs().filter((entry) => entry.ref === gateway);

        // Three rounds, the last one `complete`, each its own run for this user.
        expect(calls).toHaveLength(3);
        expect(calls.every((entry) => entry.args["userId"] === USER)).toBe(true);
        expect(new Set(calls.map((entry) => entry.dedupId)).size).toBe(3);
        expect(indexOfRun(gateway)).toBeLessThan(indexOfRun("acp_gdpr:deleteUserAcpSessions"));

        trace = [];
        failOn = (entry) => entry.kind === "run" && entry.ref === gateway;

        await expect(execute()).rejects.toThrow("failed");
        expect(completionIndex()).toBe(-1);
    });

    it("walks every chat to its end before what needs the chats gone, and when the walk fails erases the rest and fails the request", async () => {
        const walk = "agent_users:_deletePageForUserId";

        answer = (ref, round) => {
            return { cursor: null, hasMore: false, owners: [], ...(ref === walk && { isDone: round >= 450, threadInProgress: `thread-${String(round)}` }) };
        };
        await execute();

        const pages = runs().filter((entry) => entry.ref === walk);

        // Three durable steps, each page an effect of its own that goes on from the one before, and the last walk, which finds no chat.
        expect(pages).toHaveLength(451);
        expect(stepNames().filter((name) => name.startsWith("delete-user-threads-"))).toHaveLength(4);
        expect(new Set(pages.map((entry) => entry.dedupId)).size).toBe(451);
        expect(pages[449]?.args).toMatchObject({ threadInProgress: "thread-449", userId: USER });
        expect(indexOfStep("delete-user-threads-2")).toBeLessThan(indexOfStep("delete-user-thread-summaries"));

        trace = [];
        failOn = (entry) => entry.kind === "run" && entry.ref === walk;

        await expect(execute()).rejects.toThrow(`${walk} failed`);
        expect(indexOfStep("delete-auth-records")).toBeGreaterThan(-1);
        expect(completionIndex()).toBe(-1);
        expect(runs().find((entry) => entry.args["status"] === "failed")?.args).toMatchObject({ errorMessage: "Some chats could not be deleted" });

        // With the analytics erasure failing as well, the request still says that chats are left.
        trace = [];
        failOn = (entry) => entry.kind === "run" && (entry.ref === walk || entry.ref === "gdpr_steps_posthog_steps:deletePostHogPerson");

        await expect(execute()).rejects.toThrow("failed");

        // Every write that may replace what a failed request says. The end of the run writes only over one still open.
        const messages = runs().flatMap((entry) =>
            entry.args["status"] === "failed" && (entry.args["fromStatus"] as string[]).includes("failed") ? [entry.args["errorMessage"]] : [],
        );

        expect(new Set(messages)).toStrictEqual(new Set(["Some chats could not be deleted"]));
    });

    it("comes back for a chat where a reply it stopped is still saving, before the invites that lead there go, and not without end", async () => {
        const pass = "agent_deleted_authors:pseudonymiseAuthorOnOwnerShards";
        let settlingRounds = 3;

        answer = (ref) => {
            const isSettling = ref === pass && settlingRounds > 0;

            if (ref === pass) {
                settlingRounds -= 1;
            }

            return { cursor: null, hasMore: false, isSettling, owners: [] };
        };
        await execute();

        // The first pass, and three at the end: the last finds nothing settling.
        expect(runs().filter((entry) => entry.ref === pass)).toHaveLength(4);
        expect(indexOfStep("pseudonymise-chat-author-final-2")).toBeLessThan(indexOfStep("delete-user-thread-invites"));
        expect(completionIndex()).toBeGreaterThan(-1);

        trace = [];
        settlingRounds = Infinity;

        await expect(execute()).rejects.toThrow("still settling");
        expect(completionIndex()).toBe(-1);
    });

    it("completes when only the first walk failed: the last one starts over and says whether a chat is left", async () => {
        const walk = "agent_users:_deletePageForUserId";

        failOn = (entry) => entry.kind === "run" && entry.ref === walk && indexOfStep("delete-auth-records") === -1;
        await execute();

        expect(completionIndex()).toBeGreaterThan(-1);
        expect(runs().find((entry) => entry.args["status"] === "failed")).toBeUndefined();
    });

    it("waits a minute where a model request is still being sent for a chat, asks the walk again without the hold, and ends", async () => {
        const walk = "agent_users:_deletePageForUserId";

        answer = (ref, round) => {
            return { cursor: null, hasMore: false, owners: [], ...(ref === walk && { held: round <= 3, isDone: round > 3 }) };
        };
        await execute();

        const pages = runs().filter((entry) => entry.ref === walk);

        // Three held answers, each followed by a wait of its own, then the page that ends, and the last walk's. None is told of the hold.
        expect(pages).toHaveLength(5);
        expect(stepNames().filter((name) => name.startsWith("delete-user-threads-wait-"))).toEqual([
            "delete-user-threads-wait-0",
            "delete-user-threads-wait-1",
            "delete-user-threads-wait-2",
        ]);
        expect(pages.every((entry) => !("held" in entry.args))).toBe(true);
        expect(completionIndex()).toBeGreaterThan(-1);
    });

    it("keeps the address for the re-run when chats are left, also when no analytics retry could be queued or a status write failed", async () => {
        const walk = "agent_users:_deletePageForUserId";
        const minimise = "gdpr_steps_residual_deletion_steps:minimiseGdprRecords";
        const minimised = () => runs().find((entry) => entry.ref === minimise)?.args;

        failOn = (entry) =>
            entry.kind === "run" && ["gdpr_posthog_retry:schedulePostHogRetry", "gdpr_steps_posthog_steps:deletePostHogPerson", walk].includes(entry.ref);
        await expect(execute()).rejects.toThrow("failed");
        expect(minimised()).toStrictEqual({ retainEmailOf: PARAMS.requestId, userId: USER });

        trace = [];
        failOn = (entry) => entry.kind === "run" && (entry.ref === walk || entry.args["status"] === "failed");
        await expect(execute()).rejects.toThrow(`${walk} failed`);
        expect(stepNames()).toContain("log-audit-chats-left");
        expect(minimised()).toStrictEqual({ retainEmailOf: PARAMS.requestId, userId: USER });
    });

    it("deletes the PostHog person after the auth records and before reporting the request completed", async () => {
        await execute();

        const authRecords = indexOfStep("delete-auth-records");
        const postHog = indexOfStep("erase-post-hog-person");
        const completed = completionIndex();

        expect(authRecords).toBeGreaterThan(-1);
        expect(postHog).toBeGreaterThan(authRecords);
        expect(completed).toBeGreaterThan(postHog);
        // The PostHog call is the step's own work, not just its marker.
        expect(indexOfRun("gdpr_steps_posthog_steps:deletePostHogPerson")).toBeGreaterThan(postHog);
        expect(indexOfRun("gdpr_steps_posthog_steps:deletePostHogPerson")).toBeLessThan(completed);
    });

    it("deletes the user's presentations before reporting the request completed", async () => {
        await execute();

        const completed = completionIndex();
        const step = indexOfStep("delete-user-presentations");
        const call = indexOfRun("gdpr_steps_deletion_steps:deleteUserPresentations");

        expect(step).toBeGreaterThan(-1);
        expect(call).toBeGreaterThan(step);
        expect(call).toBeLessThan(completed);
        expect(runs().find((entry) => entry.ref === "gdpr_steps_deletion_steps:deleteUserPresentations")?.args).toStrictEqual({ userId: USER });
    });

    it("writes the audit entry and minimises the records after completion, and only then claims and sends the confirmation", async () => {
        await execute();

        const completed = completionIndex();
        const audit = indexOfStep("log-audit");
        const minimise = indexOfStep("minimise-gdpr-records");
        const claim = indexOfStep("claim-deletion-confirmed-email");
        const email = indexOfStep("send-deletion-confirmed-email-action");

        expect(audit).toBeGreaterThan(completed);
        expect(minimise).toBeGreaterThan(audit);
        expect(claim).toBeGreaterThan(minimise);
        expect(email).toBeGreaterThan(claim);
        expect(email).toBe(trace.findLastIndex((entry) => entry.kind === "step"));
    });

    it("still resolves, with the records minimised, when the confirmation cannot be sent", async () => {
        failOn = (entry) => entry.kind === "run" && entry.ref === "gdpr_steps_email_steps:sendDeletionConfirmedEmailAction";

        await expect(execute()).resolves.toBeUndefined();

        expect(stepNames()).toContain("log-audit");
        expect(stepNames()).toContain("minimise-gdpr-records");
    });

    it("does nothing for a request that already ended: the first status write is conditional and a refusal ends the run", async () => {
        answer = (ref) => (ref === "gdpr_functions:updateRequestProgress" ? false : { cursor: null, hasMore: false });

        await execute();

        expect(runs()[0]?.args).toMatchObject({ fromStatus: ["pending", "processing", "failed"], status: "processing" });
        expect(runs()).toHaveLength(1);
        // Checkpointed, so a replay of the instance reads this answer instead of writing again.
        expect(stepNames()).toStrictEqual(["open-deletion-request"]);
    });

    it("writes the completion audit, minimises and mails only when this run's completion applied", async () => {
        // A scheduled retry completed the request first: this run's conditional completion write is refused.
        answer = (ref, _round, args) =>
            ref === "gdpr_functions:updateRequestProgress" && args["status"] === "completed" ? false : { cursor: null, hasMore: false };
        await execute();

        expect(stepNames()).not.toContain("log-audit");
        expect(stepNames()).not.toContain("minimise-gdpr-records");
        expect(stepNames()).not.toContain("claim-deletion-confirmed-email");
        expect(stepNames()).not.toContain("send-deletion-confirmed-email-action");
    });

    it("reports completion exactly once, at 100 percent", async () => {
        await execute();

        const completions = runs().filter((entry) => entry.ref === "gdpr_functions:updateRequestProgress" && entry.args["status"] === "completed");

        expect(completions).toHaveLength(1);
        expect(completions[0]?.args).toMatchObject({ progress: 100, requestId: PARAMS.requestId });
    });

    it("reports progress that never goes backwards", async () => {
        await execute();

        const progress = runs()
            .filter((entry) => entry.ref === "gdpr_functions:updateRequestProgress")
            .map((entry) => entry.args["progress"] as number);

        expect(progress.length).toBeGreaterThan(10);
        expect(progress).toStrictEqual(progress.toSorted((a, b) => a - b));
        expect(progress[0]).toBe(3);
        expect(progress.at(-1)).toBe(100);
    });

    it("revokes sessions first, then runs the steps that need rows or secrets that a later step removes", async () => {
        await execute();

        // The request is opened (a checkpointed step) before anything is deleted.
        expect(stepNames().slice(0, 2)).toStrictEqual(["open-deletion-request", "revoke-user-sessions"]);

        const before = (early: string, late: string) => {
            // A step that never ran is index -1, which would satisfy every "earlier than" comparison.
            expect(indexOfStep(early), `${early} ran`).toBeGreaterThan(-1);
            expect(indexOfStep(late), `${late} ran`).toBeGreaterThan(-1);
            expect(indexOfStep(early), `${early} before ${late}`).toBeLessThan(indexOfStep(late));
        };

        // Needs the bot token that `delete-user-settings` removes.
        before("deregister-messenger-webhooks", "delete-user-settings");
        // Revoked at the provider while the tokens still exist.
        before("revoke-connector-grants", "delete-user-connectors");
        // A task or eval round in flight would recreate a thread after the cascade.
        before("stop-user-tasks", "delete-user-thread-cascade");
        before("stop-user-evals", "delete-user-thread-cascade");
        // A routine or a message from outside would make a new chat after the walk.
        before("deregister-messenger-webhooks", "stop-user-inbound-runs");
        before("stop-user-inbound-runs", "delete-user-thread-cascade");
        // What a run already under way still made goes once nobody can be admitted, before the vectors' last sweep and the history.
        before("delete-auth-records", "delete-user-thread-metadata-final");
        before("delete-user-thread-cascade-final", "delete-user-threads-final-0");
        before("delete-user-persistent-streams-final", "delete-user-threads-final-0");
        before("delete-user-threads-final-0", "delete-user-grant-revisions-final");
        before("delete-user-threads-final-0", "delete-user-embeddings-final");
        before("delete-auth-records", "delete-user-thread-invites");
        // Their messages in other people's chats: once their access is gone, again when no reply of theirs can still settle, and both times while
        // the invites still lead there.
        before("delete-user-thread-metadata", "pseudonymise-chat-author");
        before("delete-user-thread-metadata-final", "pseudonymise-chat-author-final-0");
        before("pseudonymise-chat-author-final-0", "delete-user-thread-invites");
        // The invites that lead to other owners' shards stay until those were swept, and nothing is written there once the grants are gone.
        before("delete-user-pages", "erase-page-traces-on-owner-shards");
        before("kill-user-sandboxes", "delete-user-thread-cascade");
        // A coding agent run in flight would post its result into a thread after the cascade.
        before("stop-user-coding-agents", "delete-user-thread-cascade");
        // The subscription is cancelled while the user still exists.
        before("cancel-user-billing", "delete-user-thread-metadata");
        // Thread-dependent rows go before the threads themselves.
        before("delete-user-thread-metadata", "delete-user-thread-cascade");
        before("delete-user-thread-cascade", "delete-user-threads-0");
        // A compaction that finished after the per-thread erase leaves a summary behind: the owner sweep runs after the threads go.
        before("delete-user-threads-0", "delete-user-thread-summaries");
        // Projects are found through workflow rows, and the document history is the last data purge.
        before("delete-user-workflow-data", "delete-user-projects");
        before("delete-auth-records", "delete-user-identity");
        // A follow write admitted before sign-in ended is caught by a last drain once nobody can be admitted.
        before("delete-user-follow-rows", "delete-user-thread-cascade");
        before("delete-auth-records", "delete-user-follow-rows-final");
        // A memory vector re-embedded during the erasure, or its cleanup record, is caught by a last memory and vector sweep.
        before("delete-auth-records", "delete-user-memory-reflection-final");
        before("delete-user-memory-reflection-final", "delete-user-embeddings-final");
        before("delete-user-embeddings", "delete-user-embeddings-final");
        before("delete-user-identity", "purge-user-document-history");
        // The admin audit log is rewritten once the user row is gone: no admin action on the person can write their address behind it.
        before("delete-user-identity", "anonymise-admin-audit-log");
        before("anonymise-admin-audit-log", "purge-user-document-history");
        before("purge-user-document-history", "erase-post-hog-person");
        // A plugin skill create that passed its erasing check before the first sweeps can commit after them: the sweeps repeat while the
        // erasing marker is still set, and before the audited deletes' history is purged.
        before("delete-user-skills", "delete-user-skills-final");
        before("delete-user-plugins", "delete-user-plugins-final");
        before("delete-auth-records", "delete-user-skills-final");
        before("delete-user-skills-final", "purge-user-document-history");
        // The by-author revisions go in their own step after each skills sweep, before the audited deletes' history is purged.
        before("delete-user-skills", "delete-user-skill-history");
        before("delete-user-skill-history", "delete-user-skills-final");
        before("delete-user-skills-final", "delete-user-skill-history-final");
        before("delete-user-skill-history-final", "purge-user-document-history");
        before("delete-user-plugins-final", "purge-user-document-history");
        before("delete-user-plugins-final", "end-account-erasure");
        // A snapshot create admitted before sign-in ended can write its rows after the first drain: the last drain runs once no
        // session can admit another, while the erasing marker still stands (a create that looks again after its inserts backs them out
        // when it sees the marker, and one before the marker is taken by the first drain).
        before("begin-account-erasure", "delete-user-snapshots");
        before("delete-user-snapshots", "delete-user-snapshots-final");
        before("delete-auth-records", "delete-user-snapshots-final");
        before("delete-user-snapshots-final", "purge-user-document-history");
        before("delete-user-snapshots-final", "end-account-erasure");
        // The final drain also runs after the marker and the two-minute grace.
        before("begin-account-erasure", "erase-pins-grace");
        before("erase-pins-grace", "delete-user-snapshots-final");
        // The fence: the last drain starts only once no create that began before the marker can still write (the create's lease and a
        // margin after the marker, read from the marker itself).
        before("begin-account-erasure", "snapshot-creates-in-flight-0");
        before("snapshot-creates-in-flight-0", "delete-user-snapshots-final");
    });

    it("waits for a snapshot create that began before the marker to pass its lease, then drains the snapshots a last time", async () => {
        const wait = "gdpr_steps_deletion_steps:snapshotCreatesInFlight";

        // Two minute-long rounds with a create still able to write, then none.
        answer = (ref, round) => (ref === wait ? { until: round < 3 ? Date.now() + 60_000 : null } : { cursor: null, hasMore: false, owners: [] });
        await execute();

        const names = stepNames();
        const final = names.indexOf("delete-user-snapshots-final");

        expect(names.filter((name) => name.startsWith("snapshot-creates-in-flight-"))).toEqual([
            "snapshot-creates-in-flight-0",
            "snapshot-creates-in-flight-1",
            "snapshot-creates-in-flight-2",
        ]);
        expect(names.filter((name) => name.startsWith("snapshot-creates-wait-"))).toEqual(["snapshot-creates-wait-0", "snapshot-creates-wait-1"]);
        expect(names.indexOf("snapshot-creates-in-flight-2")).toBeLessThan(final);
        expect(sleeps.filter((duration) => duration === "1 minute")).toHaveLength(2);
        expect(
            runs()
                .filter((entry) => entry.ref === wait)
                .map((entry) => entry.args),
        ).toEqual([{ userId: USER }, { userId: USER }, { userId: USER }]);
        expect(
            new Set(
                runs()
                    .filter((entry) => entry.ref === wait)
                    .map((entry) => entry.dedupId),
            ).size,
        ).toBe(3);
    });

    it("does not drain the snapshots a last time, or finish the erasure, while a create that began before the marker could still write after the bound", async () => {
        answer = (ref) =>
            ref === "gdpr_steps_deletion_steps:snapshotCreatesInFlight" ? { until: Date.now() + 60_000 } : { cursor: null, hasMore: false, owners: [] };

        await expect(execute()).rejects.toThrow(SNAPSHOT_WAIT_ERROR);
        expect(stepNames()).not.toContain("delete-user-snapshots-final");
        expect(completionIndex()).toBe(-1);
    });

    it("erases the callback hosts a batch per workflow step, before the auth records, each batch with its own dispatch id", async () => {
        const ref = "gdpr_steps_deletion_steps:deleteUserEventWebhookHosts";

        answer = (reference, round) => {
            return { cursor: null, hasMore: reference === ref && round < 3 };
        };
        await execute();

        const batches = runs().filter((entry) => entry.ref === ref);
        const names = stepNames().filter((name) => name.startsWith("delete-user-event-webhook-hosts-"));

        expect(batches).toHaveLength(3);
        expect(names).toStrictEqual(["delete-user-event-webhook-hosts-0", "delete-user-event-webhook-hosts-1", "delete-user-event-webhook-hosts-2"]);
        expect(new Set(batches.map((entry) => entry.dedupId)).size).toBe(3);
        expect(indexOfStep("delete-user-event-webhook-hosts-2")).toBeLessThan(indexOfStep("delete-auth-records"));
        expect(indexOfStep("delete-user-event-webhook-hosts-0")).toBeGreaterThan(indexOfStep("delete-user-settings"));
    });

    it("drains the leftover browser export pages a batch per workflow step, before the settings and the auth records", async () => {
        const ref = "browser_gdpr:deleteUserBrowserExportPages";

        answer = (reference, round) => {
            return { cursor: null, hasMore: reference === ref && round < 3 };
        };
        await execute();

        const batches = runs().filter((entry) => entry.ref === ref);
        const names = stepNames().filter((name) => name.startsWith("delete-user-browser-export-pages-"));

        expect(batches).toHaveLength(3);
        expect(names).toStrictEqual(["delete-user-browser-export-pages-0", "delete-user-browser-export-pages-1", "delete-user-browser-export-pages-2"]);
        expect(new Set(batches.map((entry) => entry.dedupId)).size).toBe(3);
        expect(indexOfStep("delete-user-browser-export-pages-2")).toBeLessThan(indexOfStep("delete-user-settings"));
        expect(indexOfStep("delete-user-settings")).toBeLessThan(indexOfStep("delete-auth-records"));
        expect(completionIndex()).toBeGreaterThan(-1);
    });

    it("starts a successor run past the browser page step ceiling, and does not delete the account in this one", async () => {
        const ref = "browser_gdpr:deleteUserBrowserExportPages";

        answer = (reference) => {
            return { cursor: null, hasMore: reference === ref };
        };

        await expect(execute()).resolves.toBeUndefined();

        expect(runs().filter((entry) => entry.ref === ref)).toHaveLength(100);
        expect(runs().filter((entry) => entry.ref === "gdpr_workflow_actions:startDeletionWorkflow")).toHaveLength(1);
        expect(stepNames()).toContain("continue-erasure-in-new-run");
        expect(stepNames()).not.toContain("delete-user-settings");
        expect(stepNames()).not.toContain("delete-auth-records");
        expect(completionIndex()).toBe(-1);
    });

    it("starts a successor run past the host step ceiling, and does not delete the auth records in this one", async () => {
        const ref = "gdpr_steps_deletion_steps:deleteUserEventWebhookHosts";

        answer = (reference) => {
            return { cursor: null, hasMore: reference === ref };
        };

        await expect(execute()).resolves.toBeUndefined();

        expect(runs().filter((entry) => entry.ref === ref)).toHaveLength(100);

        const successor = runs().filter((entry) => entry.ref === "gdpr_workflow_actions:startDeletionWorkflow");

        expect(successor).toHaveLength(1);
        expect(successor[0]?.args).toMatchObject({ requestId: PARAMS.requestId, userEmail: PARAMS.userEmail, userId: PARAMS.userId });
        // A stable id of its own, so a redelivered start creates no second run.
        expect(String(successor[0]?.args["instanceId"])).toMatch(DELETION_INSTANCE_ID);
        expect(stepNames()).toContain("continue-erasure-in-new-run");
        expect(stepNames()).not.toContain("delete-auth-records");
        expect(completionIndex()).toBe(-1);
    });

    it("sweeps skills and plugins a second time, with the same bounded batches", async () => {
        answer = (ref, round) => {
            return { cursor: null, hasMore: ref === "gdpr_steps_deletion_steps:deleteUserPlugins" && round !== 2 && round < 5 };
        };
        await execute();

        const skills = runs().filter((entry) => entry.ref === "gdpr_steps_deletion_steps:deleteUserSkills");
        const plugins = runs().filter((entry) => entry.ref === "gdpr_steps_deletion_steps:deleteUserPlugins");

        expect(skills).toHaveLength(2);
        expect(new Set(skills.map((entry) => entry.dedupId)).size).toBe(2);
        // Every batch of both sweeps has its own dispatch id.
        expect(new Set(plugins.map((entry) => entry.dedupId)).size).toBe(plugins.length);
        expect(plugins.length).toBeGreaterThanOrEqual(3);
    });

    it("repeats the by-author skill history step until no page is left", async () => {
        const ref = "gdpr_steps_deletion_steps:deleteUserSkillHistory";

        answer = (reference, round) => {
            return { cursor: null, hasMore: reference === ref && round < 4 };
        };
        await execute();

        const pages = runs().filter((entry) => entry.ref === ref);

        // Four rounds in the first sweep, then one in the final sweep.
        expect(pages.length).toBeGreaterThanOrEqual(5);
        expect(new Set(pages.map((entry) => entry.dedupId)).size).toBe(pages.length);
    });

    it("walks the memory cleanup records again from the start in the last sweep, after the first walk finished", async () => {
        const ref = "memory_gdpr:deleteUserMemoryReflectionData";

        answer = (reference) => (reference === ref ? { cleanupCursor: null, hasMore: false } : { cursor: null, hasMore: false, owners: [] });
        await execute();

        const walks = runs().filter((entry) => entry.ref === ref);

        expect(walks).toHaveLength(2);
        expect(walks[0]?.args["cleanupCursor"]).toBeUndefined();
        // `null` would read as "the records are done" and skip them: the last walk starts over.
        expect(walks[1]?.args["cleanupCursor"]).toBeUndefined();
    });

    it("uses each durable step name once, since the names key the durable log", async () => {
        await execute();

        const names = stepNames();

        expect(new Set(names).size).toBe(names.length);
    });
});

describe("account deletion workflow: shards", () => {
    it("runs every step on the user's shard, except billing which lives on the root shard", async () => {
        await execute();

        const billing = runs().filter((entry) => entry.ref === "billing_gdpr:cancelBilling");

        expect(billing).toHaveLength(1);
        expect(billing[0]).toMatchObject({ args: { referenceId: USER }, shardKey: ROOT_SHARD_KEY });

        for (const entry of runs()) {
            if (entry.ref !== "billing_gdpr:cancelBilling") {
                expect(entry.shardKey, entry.ref).toBe(USER);
            }
        }
    });
});

describe("account deletion workflow: targets", () => {
    it("aims every account-scoped call at the user being deleted, and only the e-mail calls at the address", async () => {
        await execute();

        const scoped = runs().filter((entry) => "userId" in entry.args);

        // The workflow has dozens of user-scoped calls; a handful would mean the fake stopped recording them.
        expect(scoped.length).toBeGreaterThan(30);

        for (const entry of scoped) {
            expect(entry.args["userId"], entry.ref).toBe(USER);
        }

        const emailed = runs().filter((entry) => "userEmail" in entry.args);

        expect(emailed.length).toBeGreaterThan(0);

        for (const entry of emailed) {
            expect(entry.args["userEmail"], entry.ref).toBe(PARAMS.userEmail);
        }

        // Billing is keyed by the reference id, not the user id.
        expect(runs().find((entry) => entry.ref === "billing_gdpr:cancelBilling")?.args).toStrictEqual({ erase: true, referenceId: USER });

        const reports = runs().filter((item) => item.ref === "gdpr_functions:updateRequestProgress");

        expect(reports.length).toBeGreaterThan(10);

        for (const entry of reports) {
            expect(entry.args["requestId"]).toBe(PARAMS.requestId);
        }
    });
});

describe("account deletion workflow: failure", () => {
    it("does not report completed, confirm by e-mail or audit when the PostHog step fails", async () => {
        failOn = (entry) => entry.kind === "run" && entry.ref === "gdpr_steps_posthog_steps:deletePostHogPerson";

        await expect(execute()).rejects.toThrow("deletePostHogPerson failed");

        expect(completionIndex()).toBe(-1);
        expect(stepNames()).not.toContain("send-deletion-confirmed-email-action");
        expect(stepNames()).not.toContain("log-audit");
        expect(stepNames()).not.toContain("minimise-gdpr-records");
    });

    it("stops at the first failing step, running nothing after it", async () => {
        failOn = (entry) => entry.kind === "run" && entry.ref === "gdpr_steps_deletion_steps:deleteUserThreadMetadata";

        await expect(execute()).rejects.toThrow("deleteUserThreadMetadata failed");

        expect(stepNames().at(-1)).toBe("delete-user-thread-metadata");
        expect(stepNames()).not.toContain("delete-user-thread-cascade");
        expect(stepNames()).not.toContain("delete-auth-records");
        expect(completionIndex()).toBe(-1);
    });

    it("fails the request when a step ends the run, so the person is not kept out of an account nothing works on", async () => {
        failOn = (entry) => entry.kind === "run" && entry.ref === "gdpr_steps_deletion_steps:deleteUserFiles";

        await expect(execute()).rejects.toThrow("deleteUserFiles failed");

        // Only over an open request: one that failed for a reason of its own keeps its message.
        expect(runs().at(-1)?.args).toStrictEqual({
            errorMessage: "The deletion stopped before it was complete",
            fromStatus: ["pending", "processing"],
            requestId: PARAMS.requestId,
            status: "failed",
        });

        // And the failure the instance reports is the step's, also when that write fails.
        failOn = (entry) => entry.kind === "run" && (entry.ref === "gdpr_steps_deletion_steps:deleteUserFiles" || entry.args["status"] === "failed");

        await expect(execute()).rejects.toThrow("deleteUserFiles failed");
    });

    it("leaves the request open when the engine pauses the run, which goes on later", async () => {
        failOn = (entry) => {
            if (entry.kind === "run" && entry.ref === "gdpr_steps_deletion_steps:deleteUserFiles") {
                throw new Error("Aborting engine: User called pause");
            }

            return false;
        };

        await expect(execute()).rejects.toThrow("User called pause");

        expect(runs().filter((entry) => entry.args["status"] === "failed")).toStrictEqual([]);
    });

    it("keeps the auth records when an earlier data step fails, so the deletion can resume", async () => {
        failOn = (entry) => entry.kind === "run" && entry.ref === "gdpr_steps_deletion_steps:deleteUserFiles";

        await expect(execute()).rejects.toThrow("deleteUserFiles failed");

        expect(stepNames()).not.toContain("delete-auth-records");
        expect(stepNames()).not.toContain("erase-post-hog-person");
        expect(completionIndex()).toBe(-1);
    });
});

describe("account deletion workflow: batched steps", () => {
    it("repeats a batched step until it reports no more rows", async () => {
        answer = (ref, round) => {
            return { cursor: null, hasMore: ref === "gdpr_steps_deletion_steps:deleteUserDocuments" && round < 4 };
        };

        await execute();

        const documents = runs().filter((entry) => entry.ref === "gdpr_steps_deletion_steps:deleteUserDocuments");

        expect(documents.filter((entry) => entry.dedupId?.startsWith("delete-user-documents:"))).toHaveLength(4);
        expect(completionIndex()).toBeGreaterThan(-1);
    });

    it("walks the thread cascade with the cursor each round returned", async () => {
        answer = (ref, round) =>
            ref === "gdpr_steps_deletion_steps:deleteUserThreadCascade"
                ? { cursor: `c${String(round)}`, hasMore: round < 3 }
                : { cursor: null, hasMore: false };

        await execute();

        const cursors = runs()
            .filter((entry) => entry.ref === "gdpr_steps_deletion_steps:deleteUserThreadCascade")
            .map((entry) => entry.args["cursor"]);

        // And once more from the start, after the auth records.
        expect(cursors).toStrictEqual([null, "c1", "c2", null]);
    });

    it("fails, rather than completing, when a batched step never runs out of rows", async () => {
        answer = (ref) => {
            return { cursor: null, hasMore: ref === "gdpr_steps_deletion_steps:deleteUserMemories" };
        };

        await expect(execute()).rejects.toThrow("still had rows after 10000 batches");

        expect(completionIndex()).toBe(-1);
    });
});

describe("account deletion workflow: watched repositories", () => {
    const WATCHED = "source_control_gdpr:deleteUserWatchedRepositories";

    // A raw `step.do` callback is skipped on a replay, so the body's positional dedup counter does not advance and a
    // later call can be answered with an earlier call's cached result: the erasure would be reported done unrun.
    // An id of its own, stable across replays and different per batch, cannot collide.
    it("dispatches each batch under an id of its own that a replay reproduces", async () => {
        answer = (ref, round) => {
            return { cursor: null, hasMore: ref === WATCHED && round < 3 };
        };
        await execute();

        const first = runs()
            .filter((entry) => entry.ref === WATCHED)
            .map((entry) => entry.dedupId);

        expect(first).toHaveLength(3);
        expect(new Set(first).size).toBe(3);
        expect(first.every((id) => typeof id === "string" && id.includes(PARAMS.requestId))).toBe(true);

        trace = [];
        rounds.clear();
        await execute();

        expect(
            runs()
                .filter((entry) => entry.ref === WATCHED)
                .map((entry) => entry.dedupId),
        ).toEqual(first);
    });
});

/**
 * A context whose `run` honours `dedupId` the way the workflow runtime does: a seen id answers its cached result without
 * running the effect. `ids` lists every keyed call, cached or not; `request` is the stored request the progress writes act on.
 */
const replayingContext = (
    effects: string[],
    cache: Map<string, unknown>,
    unkeyed: string[],
    options: { failOn?: string; ids?: string[]; instanceId?: string; request?: { progress: number; status: string } } = {},
) => {
    let inStep = false;
    const request = options.request ?? { progress: 0, status: "pending" };

    return {
        event: { instanceId: options.instanceId ?? "instance-1" },
        params: PARAMS,
        run: async (reference: unknown, args: Record<string, unknown>, callOptions?: { dedupId?: string }) => {
            const ref = refOf(reference);
            const isProgress = ref === "gdpr_functions:updateRequestProgress";
            const apply = (): unknown => {
                if (ref === options.failOn) {
                    throw new Error(`${ref} failed`);
                }

                if (!isProgress) {
                    // The owner sweeps report the owner shards they fenced; this fake fenced none, and has no chat to walk.
                    return { cursor: null, hasMore: false, isDone: true, owners: [] };
                }

                const from = args["fromStatus"] as string[] | undefined;

                if (from !== undefined && !from.includes(request.status)) {
                    return false;
                }

                request.status = (args["status"] as string | undefined) ?? request.status;
                request.progress = (args["progress"] as number | undefined) ?? request.progress;

                return true;
            };

            if (callOptions?.dedupId === undefined) {
                if (inStep) {
                    unkeyed.push(ref);
                }

                return apply();
            }

            options.ids?.push(callOptions.dedupId);

            if (!cache.has(callOptions.dedupId)) {
                effects.push(`${ref}#${callOptions.dedupId}`);
                cache.set(callOptions.dedupId, apply());
            }

            return cache.get(callOptions.dedupId);
        },
        step: {
            do: async (_name: string, callback: () => Promise<unknown>) => {
                inStep = true;

                try {
                    return await callback();
                } finally {
                    inStep = false;
                }
            },
            sleep: async () => undefined,
        },
    };
};

describe("account deletion workflow: replay", () => {
    it("gives every call made inside a step an id of its own, and a replayed step does not run its effect again", async () => {
        const effects: string[] = [];
        const cache = new Map<string, unknown>();
        const unkeyed: string[] = [];
        const ids: string[] = [];

        await accountDeletionWorkflowConfig.handler(replayingContext(effects, cache, unkeyed, { ids }) as never);

        expect(unkeyed).toEqual([]);
        expect(effects.length).toBeGreaterThan(30);
        // Two steps sharing an id would answer the second from the first's cache: its effect would never run.
        expect(new Set(ids).size).toBe(ids.length);
        expect(effects).toHaveLength(ids.length);

        const first = effects.length;

        // A retry within the same instance dedupes.
        await accountDeletionWorkflowConfig.handler(replayingContext(effects, cache, unkeyed) as never);

        expect(effects).toHaveLength(first);
    });

    it("leaves a completed request completed at 100 percent when a fresh instance runs for it", async () => {
        const effects: string[] = [];
        const cache = new Map<string, unknown>();
        const request = { progress: 0, status: "pending" };

        await accountDeletionWorkflowConfig.handler(replayingContext(effects, cache, [], { request }) as never);

        expect(request).toStrictEqual({ progress: 100, status: "completed" });

        const first = effects.length;

        await accountDeletionWorkflowConfig.handler(replayingContext(effects, cache, [], { instanceId: "instance-2", request }) as never);

        expect(request).toStrictEqual({ progress: 100, status: "completed" });
        // Only the open check ran: it read the stored state, not the first instance's answer.
        expect(effects).toHaveLength(first + 1);
    });

    it("re-runs the task sweeps in a fresh instance after a failure before the auth records, so a task created meanwhile is removed", async () => {
        const effects: string[] = [];
        const cache = new Map<string, unknown>();
        const request = { progress: 0, status: "pending" };
        const sweeps = (): number => effects.filter((effect) => effect.startsWith("tasks_gdpr:deleteUserTasks#stop-user-tasks")).length;

        await expect(
            accountDeletionWorkflowConfig.handler(
                replayingContext(effects, cache, [], { failOn: "gdpr_steps_deletion_steps:deleteAuthRecords", request }) as never,
            ),
        ).rejects.toThrow("deleteAuthRecords failed");

        expect(request.status).toBe("failed");
        expect(sweeps()).toBe(1);

        await accountDeletionWorkflowConfig.handler(replayingContext(effects, cache, [], { instanceId: "instance-2", request }) as never);

        expect(sweeps()).toBe(2);
        expect(request.status).toBe("completed");
    });
});

describe("account deletion workflow: usage exports", () => {
    beforeEach(() => {
        sleeps.length = 0;
    });

    const isPurge = (ref: string): boolean => ref.endsWith("purgeUserUsageFiles");

    it("waits while a usage export is live, purges again once it has ended, and then completes", async () => {
        const base = answer;

        answer = (ref, round, args) => (isPurge(ref) ? { waiting: round < 3 } : base(ref, round, args));

        await execute();

        const purges = runs().filter((entry) => isPurge(entry.ref));

        expect(purges.map((entry) => entry.args["force"])).toStrictEqual([false, false, false]);
        // The usage-export waits, plus the grace waits every deletion takes before its routes are drained (pins and saved send claims share it).
        expect(sleeps.filter((duration) => duration === "1 minute")).toHaveLength(2);
        expect(sleeps.filter((duration) => duration === "2 minutes")).toHaveLength(1);
        expect(completionIndex()).toBeGreaterThan(-1);
        // Completion is recorded only after the final purge, so the request is never complete while a purge is still pending.
        const lastPurgeAt = trace.findLastIndex((entry) => entry.kind === "run" && isPurge(entry.ref));

        expect(lastPurgeAt).toBeGreaterThan(-1);
        expect(completionIndex()).toBeGreaterThan(lastPurgeAt);
    });

    it("follows the purge's cursor from call to call, so every page of keyed runs is purged before erasure completes", async () => {
        const base = answer;
        const next = new Map<string | null, string>([
            ["page-2", "page-3"],
            [null, "page-2"],
        ]);

        answer = (ref, round, args) => {
            if (!isPurge(ref)) {
                return base(ref, round, args);
            }

            const cursor = next.get(args["cursor"] as string | null);

            return cursor === undefined ? { waiting: false } : { cursor, waiting: false };
        };

        await execute();

        const purges = runs().filter((entry) => isPurge(entry.ref));

        expect(purges.map((entry) => entry.args["cursor"])).toStrictEqual([null, "page-2", "page-3"]);
        expect(completionIndex()).toBeGreaterThan(-1);
    });

    it("forces the purge once the wait is over, so erasure finishes while a long export is still live", async () => {
        const base = answer;

        // The export never ends on its own: after the bound, the forced purge deletes its stored object but keeps its record for the sweep.
        answer = (ref, round, args) => (isPurge(ref) ? { waiting: args["force"] !== true } : base(ref, round, args));

        await execute();

        const purges = runs().filter((entry) => isPurge(entry.ref));

        expect(purges).toHaveLength(121);
        expect(purges.at(-1)?.args["force"]).toBe(true);
        expect(sleeps.filter((duration) => duration === "1 minute")).toHaveLength(120);
        expect(sleeps.filter((duration) => duration === "2 minutes")).toHaveLength(1);
        expect(completionIndex()).toBeGreaterThan(-1);
    });
});

describe("account deletion workflow: the owner-shard sweep", () => {
    it("with no shared-pin routes, still waits the grace period and sweeps again, since a write admitted earlier can create a route later", async () => {
        // The first sweep reports no routes; the grace wait and the second sweep still run.
        await execute();

        expect(stepNames()).toContain("erase-pins-on-owner-shards-0");
        expect(stepNames()).toContain("erase-pins-grace");
        expect(stepNames()).toContain("erase-pins-on-owner-shards-again-0");
        expect(sleeps).toContain("2 minutes");
    });

    it("marks the account erasing, sweeps its saved send claims, waits the one grace the pins wait too, and only then sweeps them again, before the user's own rows go", async () => {
        await execute();

        const names = stepNames();
        const marker = names.indexOf("begin-account-erasure");
        const first = names.indexOf("erase-start-claims-on-owner-shards");
        const grace = names.indexOf("erase-pins-grace");
        const again = names.indexOf("erase-start-claims-on-owner-shards-again");
        const own = names.indexOf("delete-user-integrations");

        expect([marker, first, grace, again, own].every((index) => index >= 0)).toBe(true);
        // A send admitted before the marker and saved after the first read is found by the second sweep, which cannot run before the
        // grace or before the first sweep, and the marker is up before either.
        expect(marker).toBeLessThan(first);
        expect(first).toBeLessThan(grace);
        expect(grace).toBeLessThan(again);
        expect(again).toBeLessThan(own);
    });

    it("sweeps the owner shards, waits the grace period, sweeps again, and only then drains the routes", async () => {
        // The first sweep finds a shared-pin route, so its owner shard is fenced and swept again.
        answer = (ref) =>
            ref === "gdpr_steps:erasePinsOnOwnerShards" ? { cursor: null, hasMore: false, owners: ["owner-a"] } : { cursor: null, hasMore: false, owners: [] };
        await execute();

        const names = stepNames();
        const first = names.indexOf("erase-pins-on-owner-shards-0");
        const grace = names.indexOf("erase-pins-grace");
        const again = names.indexOf("erase-pins-on-owner-shards-again-0");
        const drain = names.indexOf("delete-user-shared-pin-routes");
        const materialize = names.indexOf("materialize-pending-pin-routes");

        // Each step runs once, in this order: a pin that commits after the first sweep is found by the second, while its route still exists.
        // The owed restores of refused writes become routes after the grace wait, so the second sweep finds the pins they lead to.
        expect([first, grace, materialize, again, drain].every((index) => index >= 0)).toBe(true);
        expect(first).toBeLessThan(grace);
        expect(grace).toBeLessThan(materialize);
        expect(materialize).toBeLessThan(again);
        expect(again).toBeLessThan(drain);
        expect(sleeps).toContain("2 minutes");
    });
});

describe("account deletion workflow: the owner fences outlive the route drain", () => {
    it("lifts the fences before the routes are drained, on every owner either sweep fenced", async () => {
        // Both sweeps fence owner shards; the replay fake reports the owners it fenced.
        answer = (ref) => {
            if (ref === "gdpr_steps:erasePinsOnOwnerShards") {
                return { cursor: null, hasMore: false, owners: ["owner-a", "owner-b"] };
            }

            return { cursor: null, hasMore: false, owners: [] };
        };

        await execute();

        const names = stepNames();
        const drain = names.indexOf("delete-user-shared-pin-routes");
        const release = names.indexOf("release-pin-fences-0");

        // The owners are known only while their routes exist, so the release comes after the second sweep and before the drain removes them.
        const again = names.indexOf("erase-pins-on-owner-shards-again-0");

        expect(release).toBeGreaterThan(-1);
        expect(release).toBeGreaterThan(again);
        expect(release).toBeLessThan(drain);

        const releaseRun = runs().find((entry) => entry.ref === "gdpr_steps:releasePinFences");

        expect(releaseRun?.args).toStrictEqual({ owners: ["owner-a", "owner-b"], userId: USER });
    });

    it("does not lift the fences in the second sweep, so no write is admitted between the sweeps and the drain", async () => {
        await execute();

        const secondSweep = runs().find((entry) => entry.ref === "gdpr_steps:erasePinsOnOwnerShards" && entry.dedupId?.includes("again"));

        expect(secondSweep?.args).not.toHaveProperty("release");
    });

    it("pages each owner sweep inside one step, carrying the cursor forward, and releases every owner it fenced", async () => {
        // Each pass has two pages: the first returns a cursor, the second is the last. Both passes fence owners on each page.
        answer = (ref, _round, args) => {
            if (ref !== "gdpr_steps:erasePinsOnOwnerShards") {
                return { cursor: null, hasMore: false, owners: [] };
            }

            if (args["cursor"] === null) {
                return { cursor: "page-2", hasMore: true, owners: ["owner-a"], routes: 1 };
            }

            return { cursor: null, hasMore: false, owners: ["owner-b"], routes: 1 };
        };

        await execute();

        const names = stepNames();

        // Two pages fit in one step: the step covers its routes budget only once, so no second group step is needed.
        expect(names).not.toContain("erase-pins-on-owner-shards-1");
        expect(names).not.toContain("erase-pins-on-owner-shards-again-1");

        const sweeps = runs().filter((entry) => entry.ref === "gdpr_steps:erasePinsOnOwnerShards");

        expect(sweeps.map((entry) => entry.args["cursor"])).toStrictEqual([null, "page-2", null, "page-2"]);

        const releaseRun = runs().find((entry) => entry.ref === "gdpr_steps:releasePinFences");

        expect(releaseRun?.args).toStrictEqual({ owners: ["owner-a", "owner-b"], userId: USER });
    });

    it("passes the next action a null resume when a page from an older build carries none", async () => {
        // An action result from an older build has no `resume`: the workflow must pass `null` on, not `undefined`, to the next action.
        answer = (ref, round) => {
            if (ref !== "gdpr_steps:erasePinsOnOwnerShards") {
                return { cursor: null, hasMore: false, owners: [], resume: null, routes: 0 };
            }

            if (round === 1) {
                return { cursor: "c1", hasMore: true, owners: ["owner-a"], resume: undefined, routes: 1 };
            }

            return { cursor: null, hasMore: false, owners: [], resume: null, routes: 0 };
        };

        await execute();

        const sweeps = runs().filter((entry) => entry.ref === "gdpr_steps:erasePinsOnOwnerShards");

        expect(sweeps.slice(0, 2).map((entry) => entry.args["resume"])).toStrictEqual([null, null]);
        expect(stepNames()).toContain("erase-pins-on-owner-shards-0");
    });

    it("ends a step once its time budget is spent, and carries the cursor into the next step", async () => {
        // Each sweep action takes a step's whole time budget, so every group covers a single page.
        let clock = 0;
        const now = vi.spyOn(Date, "now").mockImplementation(() => clock);

        try {
            answer = (ref, round) => {
                if (ref !== "gdpr_steps:erasePinsOnOwnerShards") {
                    return { cursor: null, hasMore: false, owners: [], resume: null, routes: 0 };
                }

                clock += SWEEP_STEP_MS;

                if (round <= 2) {
                    return { cursor: `c${String(round)}`, hasMore: true, owners: [`owner-${String(round)}`], resume: null, routes: 1 };
                }

                return { cursor: null, hasMore: false, owners: [], resume: null, routes: 0 };
            };

            await execute();

            const names = stepNames();

            expect(names).toContain("erase-pins-on-owner-shards-2");

            const firstSweep = runs()
                .filter((entry) => entry.ref === "gdpr_steps:erasePinsOnOwnerShards")
                .slice(0, 3)
                .map((entry) => entry.args["cursor"]);

            expect(firstSweep).toStrictEqual([null, "c1", "c2"]);
        } finally {
            now.mockRestore();
        }
    });

    it("starts a new step once a step has covered its budget of routes, and resumes from the cursor it stopped at", async () => {
        // Each page holds 600 routes and asks for more, so a step stops after two pages (1,200 routes, over the 1,000 budget).
        answer = (ref, round) => {
            if (ref !== "gdpr_steps:erasePinsOnOwnerShards") {
                return { cursor: null, hasMore: false, owners: [], routes: 0 };
            }

            if (round <= 3) {
                return { cursor: `c${String(round)}`, hasMore: round < 3, owners: [`owner-${String(round)}`], routes: 600 };
            }

            return { cursor: null, hasMore: false, owners: [], routes: 0 };
        };

        await execute();

        const names = stepNames();

        expect(names).toContain("erase-pins-on-owner-shards-0");
        expect(names).toContain("erase-pins-on-owner-shards-1");

        const firstSweep = runs()
            .filter((entry) => entry.ref === "gdpr_steps:erasePinsOnOwnerShards")
            .slice(0, 3)
            .map((entry) => entry.args["cursor"]);

        expect(firstSweep).toStrictEqual([null, "c1", "c2"]);
    });
});
