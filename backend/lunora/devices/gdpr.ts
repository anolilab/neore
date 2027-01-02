/**
 * Paired devices and their call audit in the GDPR export and account deletion.
 * Wired into `gdpr/workflows/export-workflow.ts` ("collect-devices") and
 * `gdpr/workflows/deletion-workflow.ts` ("delete-user-devices"). Deletion
 * follows the residual steps' contract: at most `BATCH` rows per table per
 * call, `{ hasMore }` back, idempotent on retry.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { carryCallOf } from "../acp/lib/carry-calls";
import { deleteShardRoute } from "../lib/shard-routes";
import { MAX_DEVICES_PER_USER } from "./lib/constants";
import { inputWithoutContext, isAcpAuthTool, keySwitchOf, unattendedSwitchOf } from "./lib/state";

const BATCH = 200;

/** Calls are pruned after 30 days (`sweepDeviceCalls`); this bounds the read anyway. */
const EXPORT_CALLS_MAX = 5000;

/**
 * A guidance-bearing send waits with up to 96 KiB of the account's own skills and rule files, composed for one turn and
 * cleared when the call ends. Those are exported where they live, so the call keeps its prompt and ids and leaves the copy out:
 * a few queued sends must not push the one step that carries the export past its size limit.
 */
const exportedInput = (call: Pick<Doc<"deviceCalls">, "input" | "toolName">): string => (isAcpAuthTool(call.toolName) ? "" : (inputWithoutContext(call) ?? ""));

export const collectDevicesForExport = internalQuery
    .input({ userId: v.string() })
    .output(v.object({ calls: v.array(v.any()), devices: v.array(v.any()), signIns: v.array(v.any()) }))
    .query(async ({ args: { userId }, ctx }) => {
        const [devices, calls, signIns] = await Promise.all([
            ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER, where: { userId } }),
            ctx.db.deviceCalls.findMany({ limit: EXPORT_CALLS_MAX, orderBy: [{ createdAt: "desc" }], where: { userId } }),
            ctx.db.agentSignIns.findMany({ limit: EXPORT_CALLS_MAX, orderBy: [{ startedAt: "desc" }], where: { userId } }),
        ]);

        return {
            // The secret is a credential for that install, not data about the user.
            calls: calls.page.map((call) => {
                const { completedAt, createdAt, decision, deviceName, error, exitCode, output, status, taintedBy, threadId, toolName } = call;

                return {
                    completedAt,
                    createdAt,
                    decision,
                    deviceName,
                    error,
                    exitCode,
                    input: exportedInput(call),
                    // A restore's, a move's or a handoff's output is a list of the person's relative paths, held only until it is acknowledged: never exported. A sign-in call keeps none.
                    output: toolName === "acp_restore" || carryCallOf(toolName) !== undefined || isAcpAuthTool(toolName) ? undefined : output,
                    status,
                    taintedBy,
                    threadId,
                    toolName,
                };
            }),
            devices: devices.page.map(
                ({
                    acpOffers,
                    acpRemoteSignIn,
                    agentAuth,
                    agentUsage,
                    appVersion,
                    blockUndo,
                    contextPush,
                    createdAt,
                    filesFolders,
                    keyStarts,
                    keyStartsOffFor,
                    lastSeenAt,
                    loadAgents,
                    loadAgentTurns,
                    loadReportedAt,
                    loadWarnings,
                    manifest,
                    name,
                    platform,
                    projectIds,
                    relayRttMs,
                    transport,
                    unattended,
                    unattendedOffFor,
                    worktreeFolders,
                    worktreesLeft,
                }) => {
                    return {
                        acpOffers,
                        acpRemoteSignIn,
                        agentAuth,
                        // The reports themselves are in the export's records (`agent-usage/gdpr.ts`).
                        agentUsageReportedAt: agentUsage?.reportedAt,
                        appVersion,
                        blockUndo,
                        contextPush,
                        createdAt,
                        filesFolders,
                        keyStarts: keySwitchOf({ keyStarts, keyStartsOffFor }) !== undefined,
                        lastSeenAt,
                        loadAgents,
                        loadAgentTurns,
                        loadReportedAt,
                        loadWarnings,
                        name,
                        platform,
                        projectIds,
                        relayRttMs,
                        tools: (manifest ?? []).map((tool) => tool.name),
                        transport,
                        unattended: unattended?.map(({ agentKey, folderId }) => {
                            return { agentKey, folderId, on: unattendedSwitchOf({ unattended, unattendedOffFor }, { agentKey, folderId }) !== undefined };
                        }),
                        // `folderRepoKeys` is left out: a hash under the account's own key that says nothing without it.
                        worktreeFolders,
                        worktreesLeft,
                    };
                },
            ),
            // The state and the method's name of each attempt; the link and the agent's words are never in the export (a row holds them only while it waits).
            signIns: signIns.page.map(({ agentKey, error, methodName, startedAt, state }) => {
                return { agentKey, error, methodName, startedAt, state };
            }),
        };
    });

export const deleteUserDevices = internalMutation
    .input({ userId: v.string() })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const [devices, calls, revocations, signIns, usageAnswers] = await Promise.all([
            ctx.db.devices.findMany({ limit: BATCH, where: { userId } }),
            ctx.db.deviceCalls.findMany({ limit: BATCH, where: { userId } }),
            ctx.db.devicePairingRevocations.findMany({ limit: BATCH, where: { userId } }),
            ctx.db.agentSignIns.findMany({ limit: BATCH, where: { userId } }),
            ctx.db.deviceUsageAnswers.findMany({ limit: BATCH, where: { userId } }),
        ]);

        await Promise.all([
            ...signIns.page.map(async (row) => await ctx.db.delete("agentSignIns", row._id)),
            ...usageAnswers.page.map(async (row) => await ctx.db.delete("deviceUsageAnswers", row._id)),
            ...devices.page.map(async (row) => await ctx.db.delete("devices", row._id)),
            ...calls.page.map(async (row) => await ctx.db.delete("deviceCalls", row._id)),
            ...revocations.page.map(async (row) => await ctx.db.delete("devicePairingRevocations", row._id)),
        ]);

        // The host ingest finds a device's owner through its route (`registerDevice`); it must not outlive the device.
        for (const device of devices.page) {
            await deleteShardRoute(ctx, "device", device._id as string);
        }

        return { hasMore: [devices, calls, revocations, signIns, usageAnswers].some(({ page }) => page.length >= BATCH) };
    });
