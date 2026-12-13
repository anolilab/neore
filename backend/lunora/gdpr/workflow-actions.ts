import { v } from "lunorash/server";

import { internalAction } from "../_generated/server";
import { withDependency } from "../lib/dependency";

export const startExportWorkflow = internalAction
    .input({
        requestId: v.id("gdprRequests"),
        userEmail: v.string(),
        userId: v.string(),
    })
    .action(async ({ args, ctx: context }) => {
        // `create` starts a durable instance and resolves once it is ACCEPTED, not
        // once it completes — the same contract the earlier export component had.
        await withDependency("workflow engine", () => context.workflows.get("dataExportWorkflow").create({ params: args }));
    });

/** Cloudflare's answer to a `create` whose id is already taken: the instance exists, which is what the caller asked for. */
const INSTANCE_EXISTS = /already[ _.]exist/iu;

export const startDeletionWorkflow = internalAction
    .input({
        // A stable id, for a run that starts its own successor: a redelivered start finds the instance and creates no second one.
        instanceId: v.optional(v.string().max(100)),
        requestId: v.id("gdprRequests"),
        userEmail: v.string(),
        userId: v.string(),
    })
    .output(v.null())
    .action(async ({ args: { instanceId, ...params }, ctx: context }) => {
        try {
            await withDependency("workflow engine", () =>
                context.workflows.get("accountDeletionWorkflow").create({ ...(instanceId !== undefined && { id: instanceId }), params }),
            );
        } catch (error) {
            if (instanceId === undefined || !INSTANCE_EXISTS.test(String(error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : error))) {
                throw error;
            }
        }

        // Declared `.output(v.null())`; return it rather than falling off the
        // end, which yields `undefined` and does not match the contract.
        return null;
    });
