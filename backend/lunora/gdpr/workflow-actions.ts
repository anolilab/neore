import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction } from "../_generated/server";
import { withDependency } from "../lib/dependency";
import { MAX_LENGTH } from "../lib/validators";
import { DELETION_STOPPED_MESSAGE } from "./constants";

/**
 * Cloudflare's answer to a `create` whose id is already taken (`instance.already_exists`, `AlreadyExists`, "already exists"): the instance
 * exists, which is what the caller asked for.
 */
export const INSTANCE_EXISTS = /already[ _.-]?exist/iu;

export const startExportWorkflow = internalAction
    .input({
        // For a run that starts its own successor (the removed hosts' pages passed one run's steps): a stable id, so a redelivered start
        // finds the instance, and where the walk goes on.
        instanceId: v.optional(v.string().max(100)),
        requestId: v.id("gdprRequests"),
        resume: v.optional(v.object({ cursor: v.optional(v.string()), nextPage: v.number() })),
        userEmail: v.string(),
        userId: v.string(),
    })
    .action(async ({ args: { instanceId, ...params }, ctx: context }) => {
        // `create` starts a durable instance and resolves once it is ACCEPTED, not
        // once it completes — the same contract the earlier export component had.
        try {
            await withDependency("workflow engine", () =>
                context.workflows.get("dataExportWorkflow").create({ ...(instanceId !== undefined && { id: instanceId }), params }),
            );
        } catch (error) {
            if (instanceId === undefined || !INSTANCE_EXISTS.test(String(error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : error))) {
                throw error;
            }
        }
    });

export const startDeletionWorkflow = internalAction
    .input({
        // A stable id, for a run that starts its own successor: a redelivered start finds the instance and creates no second one.
        instanceId: v.optional(v.string().max(100)),
        requestId: v.id("gdprRequests"),
        userEmail: v.string(),
        userId: v.string(),
        // The language of the confirmation mail (`DeletionParams.userLanguage`).
        userLanguage: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.null())
    .action(async ({ args: { instanceId, ...params }, ctx: context }) => {
        try {
            await withDependency("workflow engine", () =>
                context.workflows.get("accountDeletionWorkflow").create({ ...(instanceId !== undefined && { id: instanceId }), params }),
            );
        } catch (error) {
            if (instanceId === undefined || !INSTANCE_EXISTS.test(String(error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : error))) {
                // While the request stays open the person cannot sign in (`auth/deletion-sign-in-guard.ts`), and nothing works on it. A successor's
                // start is retried by the run that makes it.
                if (instanceId === undefined) {
                    await context.runMutation(internal.gdpr.functions.updateRequestProgress, {
                        errorMessage: DELETION_STOPPED_MESSAGE,
                        fromStatus: ["pending"],
                        requestId: params.requestId,
                        status: "failed",
                    });
                }

                throw error;
            }
        }

        // Declared `.output(v.null())`; return it rather than falling off the
        // end, which yields `undefined` and does not match the contract.
        return null;
    });
