/**
 * Device tools: the agent-side proxy for tools that run on the user's own
 * computer through the desktop shell.
 *
 * One AI SDK tool per entry of each online device's verified manifest. Calling
 * one creates a signed `deviceCalls` row (`devices/internal.ts`), which the
 * shell's page picks up over its live query; the device asks the user in a
 * LOCAL window, runs it and returns a signed result. This side only waits:
 * it polls the row with backoff until it is terminal, the claim window or
 * deadline passes, or the run is aborted.
 *
 * The tools exist only for interactive runs in a thread the user owns alone
 * (`getDeviceToolContext`); `buildAgentTools` never asks for them headless.
 */
import type { ToolSet } from "ai";
import { jsonSchema, tool } from "ai";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import type { ToolCtx } from "../../agent/client/create-tool";
import {
    DEVICE_CLAIM_WINDOW_MS,
    DEVICE_POLL_INITIAL_MS,
    DEVICE_POLL_MAX_MS,
    MAX_DEVICE_CALLS_PER_RUN,
    MAX_DEVICE_OUTPUT_BYTES,
} from "../../devices/lib/constants";
import { isOwnBrowserOn } from "../../devices/lib/extension";
import type { DeviceManifestTool } from "../../devices/lib/manifest";
import { capUtf8 } from "../../devices/lib/signing";
import { parseSimulatorOutput } from "../../devices/lib/simulator-output";
import { computeTaint, computeUnattendedTaint, mergeTaint } from "../../devices/lib/taint";
import type { DeviceTaintSource } from "../../devices/lib/taint";
import { toolsLogger } from "../../lib/logger";
import { SAFE_SYSTEM_CONTEXT } from "../../vault/site-login-turn";
import { type ScreenshotFields, screenshotModelOutput } from "../tools/screenshot-output";
import toonEncodeOutput from "../tools/toon-encode";
import { sleep } from "../tools/utilities";

/** Where a device runtime tool goes. The runtime name alone cannot say. */
export interface DeviceToolDescriptor {
    deviceId: string;
    deviceName: string;
    toolName: string;
}

export interface DeviceToolsResult {
    descriptors: Map<string, DeviceToolDescriptor>;
    tools: ToolSet;
}

const MAX_TOOL_NAME = 64;

/**
 * Runtime name the model sees: `device_<last 6 of the id>__<tool>`, at most 64
 * characters (the providers' limit). Collisions get `_2`, `_3`, … in encounter
 * order — deterministic for the same devices in the same order, which is what a
 * resumed run rebuilds.
 */
export const deviceRuntimeToolName = (deviceId: string, toolName: string, taken: { has: (name: string) => boolean } = new Set()): string => {
    const tag = deviceId
        .replaceAll(/[^a-z0-9]/giu, "")
        .slice(-6)
        .toLowerCase();
    const base = `device_${tag}__${toolName}`.slice(0, MAX_TOOL_NAME - 3);
    let name = base;
    let suffix = 1;

    while (taken.has(name)) {
        suffix += 1;
        name = `${base}_${String(suffix)}`;
    }

    return name;
};

/**
 * What the model gets back. `status` says how a failed call ended, so the chat
 * can word it ("denied on …", "expired") without parsing the English `error`.
 */
export type DeviceToolOutput =
    | { error: string; ok: false; output?: string; status?: "denied" | "expired" | "failed" }
    | { backgrounded?: boolean; exitCode?: number; ok: true; output: string; screenshot?: string; screenshotFormat?: string; truncated?: boolean };

interface CallState {
    createdAt: number;
    deadline: number;
    error?: string;
    exitCode?: number;
    jobId?: string;
    output?: string;
    status: "claimed" | "completed" | "denied" | "expired" | "failed" | "pending";
    truncated?: boolean;
}

const CREATE_ERRORS: Record<string, string> = {
    busy: "The device already has several actions waiting for approval. Wait for the user to answer them before asking again.",
    ineligible: "This device tool is not available in this conversation.",
    input_too_large: "The input for this device tool is too large.",
    offline: "The user's device is offline.",
    outdated: "The user's Neore app on that computer is out of date and cannot run this action. Ask them to update it.",
    rate_limited: "Too many device actions in a short time. Try again later.",
    wake_limit: "Two commands of this chat already wake it. Wait for one to end, stop one, or run this command without wake.",
};

/** What the model gets back for a terminal call. */
export const toDeviceToolOutput = (state: CallState | null): DeviceToolOutput => {
    if (!state) {
        return { error: "The device action disappeared.", ok: false };
    }

    const output = state.output === undefined ? undefined : capUtf8(state.output, MAX_DEVICE_OUTPUT_BYTES).text;

    switch (state.status) {
        case "completed": {
            return {
                ok: true,
                output: output ?? "",
                ...(state.exitCode !== undefined && { exitCode: state.exitCode }),
                ...(state.truncated === true && { truncated: true }),
                // The chat row offers a stop while the command may still run.
                ...(state.jobId !== undefined && { backgrounded: true }),
            };
        }
        case "denied": {
            return { error: "The user denied this action on their device. Do not retry it unless they ask.", ok: false, status: "denied" };
        }
        case "failed": {
            return { error: state.error ?? "The device action failed.", ok: false, status: "failed", ...(output !== undefined && { output }) };
        }
        default: {
            return { error: state.error ?? "The device did not answer in time.", ok: false, status: "expired" };
        }
    }
};

/** What the model is told of a machine nobody sits at: it is refused there after outside content, so it asks for everything it needs at once. */
const unattendedNote = (name: string): string =>
    `Runs on the user's own machine "${name}" without asking anyone, under rules its owner set there. It is refused once this chat has read outside content, the result of a device tool included, so ask for everything you need from the machine in one step.`;

/** A simulator's answer, with the picture of its screen in the fields the browser tool has its own in: it is stored, shown and given to the model the same way. */
const withScreenshot = (output: DeviceToolOutput): DeviceToolOutput => {
    if (!output.ok) {
        return output;
    }

    const { text, ...screenshot } = parseSimulatorOutput(output.output);

    return { ...output, ...screenshot, output: text };
};

/** `shell_run` without the inputs that arrange a woken turn, which a run not known to be the person's own is not offered. */
const withoutWake = (inputSchema: unknown): unknown => {
    const { properties, ...schema } = inputSchema as { properties?: Record<string, unknown> };

    if (properties?.wake === undefined) {
        return inputSchema;
    }

    return { ...schema, properties: Object.fromEntries(Object.entries(properties).filter(([name]) => name !== "wake" && name !== "wakeMinutes")) };
};

/** Where a device's tools run and whether anybody is asked, as the model is told. */
const placeNote = (device: { name: string; ownBrowser: boolean; unattended: boolean }): string => {
    if (device.unattended) {
        return unattendedNote(device.name);
    }

    return device.ownBrowser
        ? `Runs in the user's own browser "${device.name}", where they are signed in, on sites they allow there.`
        : `Runs on the user's own computer "${device.name}" and asks them to approve it there first.`;
};

type DeviceCtx = Pick<ActionCtx, "runMutation" | "runQuery">;

/**
 * Waits for a call to finish. Gives up — marking it expired, so a late
 * approval on the device can never run it — when nobody claimed it within the
 * claim window, its deadline passed, or the run was aborted.
 */
export const awaitDeviceCall = async (
    ctx: DeviceCtx,
    callId: Id<"deviceCalls">,
    options: { abortSignal?: AbortSignal; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<CallState | null> => {
    const now = options.now ?? Date.now;
    const wait = options.sleep ?? sleep;
    let delay = DEVICE_POLL_INITIAL_MS;

    for (;;) {
        const state = (await ctx.runQuery(internal.devices.internal.getDeviceCallState, { callId })) as CallState | null;

        if (!state || (state.status !== "pending" && state.status !== "claimed")) {
            return state;
        }

        let reason: string | undefined;

        if (options.abortSignal?.aborted) {
            reason = "The run was stopped.";
        } else if (state.status === "pending" && now() - state.createdAt > DEVICE_CLAIM_WINDOW_MS) {
            reason = "The user's device is offline.";
        } else if (now() > state.deadline) {
            reason = "The device did not answer in time.";
        }

        if (reason !== undefined) {
            return (await ctx.runMutation(internal.devices.internal.expireDeviceCall, { callId, reason })) as CallState | null;
        }

        await wait(delay);
        delay = Math.min(delay * 2, DEVICE_POLL_MAX_MS);
    }
};

/**
 * What a run's prompt and tools bring that no message shows: knowledge, memories, project text, team notes, skills, stored instructions, and the
 * descriptions of MCP servers and connectors. The person's own browser may open a page unasked, so there each of them counts as read, by the allowlist a
 * saved login is held to. A run that recorded nothing counts too.
 */
const promptTaint = (ctx: Pick<ToolCtx, "runToolSources" | "runTurn">, hasLocalServers: boolean): DeviceTaintSource[] => {
    const { runToolSources, runTurn } = ctx;
    const isOwnText =
        runTurn !== undefined &&
        runTurn.systemContext.includes("instructions") &&
        runTurn.systemContext.every((kind) => SAFE_SYSTEM_CONTEXT.has(kind)) &&
        runToolSources !== undefined &&
        runToolSources.every((source) => source === "builtin" || source === "device") &&
        !hasLocalServers;

    return isOwnText ? [] : ["knowledge"];
};

/**
 * The device tools an interactive run in `threadId` gets — none when the
 * thread is not eligible or no device is online. A machine nobody sits at is
 * offered only when `impersonated` is known to be `false`.
 */
export const buildDeviceTools = async (ctx: DeviceCtx, options: { impersonated?: boolean; threadId: string; userId: string }): Promise<DeviceToolsResult> => {
    const { impersonated, threadId, userId } = options;
    const run = { threadId: threadId as Id<"threads">, userId, ...(impersonated !== undefined && { impersonated }) };
    const context = await ctx.runQuery(internal.devices.internal.getDeviceToolContext, { ...run, now: Date.now() });
    const tools: ToolSet = {};
    const descriptors = new Map<string, DeviceToolDescriptor>();

    if (!context) {
        return { descriptors, tools };
    }

    // Per tool-set build = per run; a run resumed after a chat-side approval builds anew.
    let calls = 0;

    // Asked only for a person who paired one: the flag is a call to another service.
    const hasOwnBrowser = context.devices.some((device) => device.ownBrowser) && (await isOwnBrowserOn(userId));
    const devices = context.devices.filter((device) => !device.ownBrowser || hasOwnBrowser);
    // A local MCP server of a computer describes its tools itself.
    const hasLocalServers = devices.some((device) => (device.tools as DeviceManifestTool[]).some((manifestTool) => manifestTool.kind === "mcp"));

    for (const device of devices) {
        for (const manifestTool of device.tools as DeviceManifestTool[]) {
            const isSimulator = manifestTool.kind === "simulator";
            const runtimeName = deviceRuntimeToolName(device.deviceId, manifestTool.name, descriptors);

            descriptors.set(runtimeName, { deviceId: device.deviceId, deviceName: device.name, toolName: manifestTool.name });
            tools[runtimeName] = tool({
                description: `${placeNote(device)} ${manifestTool.description}`,
                execute: async (input: unknown, { abortSignal, messages, toolCallId }): Promise<DeviceToolOutput> => {
                    calls += 1;

                    if (calls > MAX_DEVICE_CALLS_PER_RUN) {
                        return { error: `At most ${String(MAX_DEVICE_CALLS_PER_RUN)} device actions per reply.`, ok: false };
                    }

                    const created = await ctx.runMutation(internal.devices.internal.createDeviceCall, {
                        ...run,
                        deviceId: device.deviceId as Id<"devices">,
                        input: JSON.stringify(input ?? {}),
                        // The person's own browser opens and reads some sites unasked, so there too only what they typed is their asking.
                        taintedBy: mergeTaint(
                            context.taintedBy,
                            // Read at the call: the run records both once its context has loaded, after the tools are built.
                            device.ownBrowser ? promptTaint(ctx as Pick<ToolCtx, "runToolSources" | "runTurn">, hasLocalServers) : undefined,
                            device.unattended || device.ownBrowser ? computeUnattendedTaint(messages) : computeTaint(messages),
                        ),
                        toolCallId,
                        toolName: manifestTool.name,
                    });

                    if ("error" in created) {
                        return { error: CREATE_ERRORS[created.error] ?? "The device action could not be started.", ok: false };
                    }

                    toolsLogger.debug(`[DEVICE] Call ${created.callId} → ${device.name}:${manifestTool.name}`);

                    const callId = created.callId as Id<"deviceCalls">;
                    const output = toDeviceToolOutput(await awaitDeviceCall(ctx, callId, { abortSignal }));

                    if (!isSimulator) {
                        return output;
                    }

                    const shown = withScreenshot(output);

                    if (shown.ok && shown.screenshot !== undefined) {
                        // The run has its answer whether or not this works: the call loses its picture by itself a little later.
                        await ctx.runMutation(internal.devices.internal.dropDeviceCallPicture, { callId }).catch((error: unknown) => {
                            toolsLogger.warn("[DEVICE] A picture stayed in its call", { callId, error: String(error) });
                        });
                    }

                    return shown;
                },
                inputSchema: jsonSchema(
                    (manifestTool.name === "shell_run" && impersonated !== false
                        ? withoutWake(manifestTool.inputSchema)
                        : manifestTool.inputSchema) as Parameters<typeof jsonSchema>[0],
                ),
                ...(isSimulator && {
                    toModelOutput: ({ output }: { output: unknown }) => screenshotModelOutput(output as ScreenshotFields) ?? toonEncodeOutput(output),
                }),
            }) as ToolSet[string];
        }
    }

    return { descriptors, tools };
};
