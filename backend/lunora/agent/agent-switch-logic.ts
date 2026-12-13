/**
 * The pure half of a thread's agent switch: how the switch is stored on a message row, and
 * how a row is read back. A switch is one `system` row with no text, so no model ever sees
 * it, and the transcript shows it as a divider. Its payload rides in `providerMetadata`,
 * which already holds opaque per-row facts (`neoreJob`) and is nobody's model input.
 */
import { resolveRetiredModelId } from "@neore/ai/models";

import { type AgentSwitchPart, type SwitchAgentRef, vAgentSwitch } from "./agent-switch-validators";

import { AGENT_SWITCH_KEY } from "./agent-switch-shape";

/** The part a row carries, or `undefined` for every other row (and for a part that does not check). */
export const agentSwitchOf = (row: { providerMetadata?: unknown }): AgentSwitchPart | undefined => {
    const metadata = row.providerMetadata as Record<string, unknown> | undefined;
    const stored = metadata?.[AGENT_SWITCH_KEY];

    if (stored === undefined) {
        return undefined;
    }

    const parsed = vAgentSwitch.safeParse(stored);

    return parsed.ok ? parsed.value : undefined;
};

/** The `message` and `providerMetadata` of the row that records `part`. Throws on a part that does not check. */
export const agentSwitchRowContent = (
    part: AgentSwitchPart,
): { message: { content: string; role: "system" }; providerMetadata: Record<string, Record<string, unknown>> } => {
    const checked = vAgentSwitch.parse(part);

    return { message: { content: "", role: "system" }, providerMetadata: { [AGENT_SWITCH_KEY]: checked } };
};

/**
 * The string that tells agents apart where a map or a comparison needs one: a model's id, or the host triple.
 * A model keeps its bare id, so callers that hold only a model id compare against it directly. The key is exact: the
 * handoff context of an earlier departure is stored under it, and two removed models that now run the same model must
 * not overwrite each other's. Whether a pick is a switch at all is {@link sameAgent}.
 */
export const agentKeyOf = (agent: SwitchAgentRef): string =>
    agent.kind === "model" ? agent.model : `host:${JSON.stringify([agent.hostId, agent.agentKey, agent.folderId])}`;

/**
 * Whether naming `b` on a thread that runs `a` is no switch. A model Cloudflare removed is the same agent as the model
 * that now runs it, so naming that model again writes no divider.
 */
export const sameAgent = (a: SwitchAgentRef, b: SwitchAgentRef): boolean =>
    a.kind === "model" && b.kind === "model" ? resolveRetiredModelId(a.model) === resolveRetiredModelId(b.model) : agentKeyOf(a) === agentKeyOf(b);

/** The newest switch among `rows` (newest first, as a path walk returns them), if any. */
export const lastAgentSwitch = (rows: ReadonlyArray<{ providerMetadata?: unknown }>): AgentSwitchPart | undefined =>
    rows.map((row) => agentSwitchOf(row)).find((part) => part !== undefined);

export { AGENT_SWITCH_KEY } from "./agent-switch-shape";

/**
 * The part as a client is sent it. The handoff is transcript text for the next model, not for the divider, and a coding agent
 * is named by its label and folder alone: the computer's id, the agent's key and the folder's id are not for a reader of a
 * thread (a public copy of it included).
 */
export const agentSwitchForWire = (part: AgentSwitchPart): Omit<AgentSwitchPart, "catchUp" | "from" | "handoff" | "to"> & { from: unknown; to: unknown } => {
    const { from, to, ...withText } = part;
    const rest = Object.fromEntries(Object.entries(withText).filter(([key]) => key !== "catchUp" && key !== "handoff")) as Omit<
        AgentSwitchPart,
        "catchUp" | "from" | "handoff" | "to"
    >;
    const labelsOf = (agent: SwitchAgentRef) =>
        agent.kind === "host" ? { agentLabel: agent.agentLabel, folderLabel: agent.folderLabel, kind: agent.kind } : agent;

    return { ...rest, from: labelsOf(from), to: labelsOf(to) };
};

/**
 * A stored row as a reader who is not the thread's owner is sent it: a divider's payload is replaced by the display form
 * (`agentSwitchForWire`), or dropped when it does not parse, so a raw read carries no computer id, agent key, folder id or
 * handoff. The stored row is untouched.
 */
export const withoutSwitchIds = <T extends { providerMetadata?: unknown }>(row: T): T => {
    const metadata = row.providerMetadata as Record<string, unknown> | undefined;

    if (!metadata || !(AGENT_SWITCH_KEY in metadata)) {
        return row;
    }

    const others = Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== AGENT_SWITCH_KEY));
    const part = agentSwitchOf(row);

    return { ...row, providerMetadata: part ? { ...others, [AGENT_SWITCH_KEY]: agentSwitchForWire(part) } : others };
};
