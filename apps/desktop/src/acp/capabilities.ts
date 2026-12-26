/**
 * What an agent told us at the handshake, as a capability report (`@neore/ai/capabilities`,
 * provider-capabilities.md §5). Pure, and keyed by what the agent ADVERTISED, never by its name.
 *
 * Only the `sessions` members are mapped from the handshake: they are the ones something here acts on (the import of
 * an agent's saved sessions). The options the agent offers are known only once it has opened a session, and are added
 * by {@link withOptionCapabilities}. A member left out reads as `unknown`, which hides its control; reporting one
 * nothing here enforces would be worse than leaving it out.
 */
import type { CapabilityReport } from "@neore/ai/capabilities";

import type { SessionStatePatch } from "./host-events";
import type { Handshake } from "./protocol";
import type { AgentCapabilities } from "./types";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const NATIVE = { degradation: "none", supported: true } as const;
const NOT_OFFERED = { reason: "not_offered", supported: false } as const;

/** The most models a report keeps: the backend's own limit (`lunora/lib/capability-report.ts`). */
const MAX_MODELS = 200;

/**
 * `steers` (the agent advertised `neore/steer`, and it is Neore's own on this computer) is the one member read from an extension: a message sent while a turn runs reaches the model at its next step. Nothing in the web composer acts on it for a host turn yet.
 *
 * `loadSession` is a boolean; `sessionCapabilities.list` and `.fork` are "present means supported" (ACP: omitted or `null` is no
 * support, `{}` is support). The agent answered the handshake, so what it left out is not offered, not unknown.
 */
export const reportFromHandshake = (capabilities: AgentCapabilities, now: number, steers = false): CapabilityReport => {
    const sessionCapabilities = isRecord(capabilities.sessionCapabilities) ? capabilities.sessionCapabilities : {};

    return {
        groups: {
            sessions: {
                fork: isRecord(sessionCapabilities.fork) ? NATIVE : NOT_OFFERED,
                listNative: isRecord(sessionCapabilities.list) ? NATIVE : NOT_OFFERED,
                load: capabilities.loadSession === true ? NATIVE : NOT_OFFERED,
            },
            // Said only where it is true (the agent advertised `neore/steer` and the core's flag says it is Neore's own), so any other report is as it was.
            ...steers && { turns: { followUp: { kind: "steer" as const } } },
        },
        reportedAt: now,
        version: 1,
    };
};

/**
 * Whether the handshake's `neore/steer` note counts: only Neore's own agent (the core's `firstParty` flag, never its name) on this computer. The same rule
 * as `AgentSession.steerAdvertised`, for the report made before a session exists.
 */
export const steers = (handshake: Pick<Handshake, "steerControl">, firstParty: boolean, folderIsRemote: boolean): boolean => firstParty && !folderIsRemote && handshake.steerControl;

/** The first option the agent filed under a category, if it sent any. The category is read without regard to case, as the backend reads it. */
const optionIn = (options: SessionStatePatch, category: string) => options.configOptions?.find((option) => option.category?.toLowerCase() === category);

/**
 * What the agent offered when it opened the session (`agent-options.ts#resolveOptions`), added to its handshake report: the
 * models it can run (`identity.models`) and whether it has a reasoning-effort setting (`identity.reasoningEffort`). Only a
 * model option counts as a selectable model, since only an option can be changed (`acp_set_config`); the legacy model list
 * is read-only and reports none. The agent's session modes (Plan, Build ...) are not permission modes the runner enforces,
 * so they are not reported as `permissions.modes`. Read from the option's category, never from the agent's or a model's name.
 */
export const withOptionCapabilities = (report: CapabilityReport, options: SessionStatePatch): CapabilityReport => {
    // Every model option's choices, each model once: an agent may file more than one option under `model`. The backend takes at
    // most MAX_MODELS (`lunora/lib/capability-report.ts`), and a longer list would replace the whole report, so this stops there.
    const choices = new Map<string, string>();
    const configOptions = options.configOptions ?? [];

    for (const option of configOptions) {
        if (option.category?.toLowerCase() === "model") {
            for (const choice of option.choices) {
                if (!choices.has(choice.value) && choices.size < MAX_MODELS) {
                    choices.set(choice.value, choice.name);
                }
            }
        }
    }

    const models = [...choices].map(([id, name]) => {
        return { id, name };
    });

    return {
        ...report,
        groups: {
            ...report.groups,
            identity: {
                ...report.groups.identity,
                models,
                reasoningEffort: optionIn(options, "thought_level") === undefined ? NOT_OFFERED : NATIVE,
            },
        },
    };
};

/**
 * What a session on this computer's own folder offers when its turns are recorded (`checkpoints/`): the files can be put back to before an earlier
 * prompt, but the agent keeps its memory of the later turns (`divergent`, decided by the owner), and nothing rewinds the agent itself. Reported for any
 * session whose turns can be recorded; the folder's switch is the computer's own gate and the backend adds its own (a ready checkpoint, the protocol).
 */
export const withCheckpointCapabilities = (report: CapabilityReport): CapabilityReport => {
    return {
        ...report,
        groups: {
            ...report.groups,
            checkpoints: {
                fileRollback: { degradation: "divergent", note: "The files go back to before the prompt; the agent still remembers the later turns.", supported: true },
                memoryRollback: NOT_OFFERED,
            },
        },
    };
};
