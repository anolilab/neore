/** The words of the inference server list, apart from the page so they can be tested. */
import type { InferenceUseView, ServerUse } from "../../inference/host";
import type { AgentLinkView } from "../../inference/links";
import type { FailureCause } from "../../inference/log";
import type { ServerModel, ServerProbe } from "../../inference/probe";
import type { ServerView } from "../../inference/registry";

const SHOWN_MODELS = 8;

const REASONS: Record<string, string> = {
    ECONNREFUSED: "Nothing is listening at that address.",
    EHOSTUNREACH: "That computer cannot be reached.",
    ENETUNREACH: "This computer is not on that network.",
    ENOTFOUND: "No computer has that name on this network.",
    ENOTLAN: "That name points outside your private network, so it is not used.",
    ETIMEDOUT: "That computer did not answer. It may be off or asleep.",
};

const count = (value: number, one: string): string => `${value.toLocaleString("en")} ${one}${value === 1 ? "" : "s"}`;

/** One line on how the server is, as of its last answer. */
export const statusLine = ({ isFresh, probe }: Pick<ServerView, "isFresh" | "probe">): string => {
    if (probe === undefined) {
        return "Not asked yet.";
    }

    const age = isFresh ? "" : " (as of the last check)";

    switch (probe.state) {
        case "down": {
            return `Not reachable${age}. ${REASONS[probe.detail ?? ""] ?? `The connection failed (${probe.detail ?? "unknown"}).`}`;
        }
        case "empty": {
            return `Running${age}, but it lists no chat model. Load or download one there.`;
        }
        case "error": {
            return `Not usable${age}: ${probe.detail ?? "it did not answer as a model server"}.`;
        }
        case "refused": {
            return `Running${age}, but it wants a different key.`;
        }
        default: {
            return `Ready${age}. ${probe.kind === "other" ? "" : `${probe.kind}, `}${count(probe.models.length, "model")}, answered in ${String(probe.latencyMs ?? 0)} ms.`;
        }
    }
};

/** How busy the server is and how much its prompt cache saves, or `undefined` when it says neither. */
export const loadLine = ({ cache, load }: Pick<ServerProbe, "cache" | "load">): string | undefined => {
    const parts: string[] = [];

    if (load) {
        const slots = load.slots === undefined ? "" : ` of ${String(load.slots)}`;

        parts.push(`${String(load.running)}${slots} answering`, `${String(load.waiting)} waiting`);
    }

    if (cache) {
        parts.push(`${String(Math.round(cache.hitRate * 100))}% of prompt tokens came from its cache`);
    }

    return parts.length === 0 ? undefined : parts.join(" · ");
};

/** What to do about the last failure. Written here, never the server's own text. */
const ADVICE: Readonly<Record<FailureCause, string>> = {
    cancelled: "It was stopped by whoever asked.",
    "context-overflow": "The request was longer than the model's context window. Start a new chat, or serve the model with a larger window.",
    dropped: "The server broke off mid-answer. It may have crashed or run out of memory: see its own log.",
    empty: "The model answered with no text. The prompt may fill its context window.",
    "line-full": "Too many requests were waiting. Send fewer at once, or raise how many the server gets.",
    "model-missing": "The server does not have the model that was asked for.",
    "no-vision": "The model reads no images.",
    "tool-format": "The model cannot use tools, or wrote a broken tool call. Use a model made for tools.",
    unauthorized: "The server wants a different key.",
    unknown: "The server refused the request: see its own log.",
    unreachable: "The server could not be reached.",
    "unsupported-field": "The server refused a field of the request. Update the server.",
    "wait-expired": "No place came free in ten minutes. Raise how many requests the server gets, or use a second one.",
};

/** How the requests of this app went, and what to do about the last failure. */
export const useLines = ({ line, stats }: Pick<ServerUse, "line" | "stats">, now: number): string[] => {
    const lines: string[] = [];

    if (line.active > 0 || line.waiting > 0) {
        lines.push(`From Neore now: ${String(line.active)} running, ${String(line.waiting)} waiting.`);
    }

    if (stats.requests > 0) {
        const parts = [
            count(stats.requests, "request"),
            ...(stats.tokens > 0 ? [count(stats.tokens, "token")] : []),
            ...(stats.ttftMs === undefined ? [] : [`first token after ${(stats.ttftMs / 1000).toFixed(1)} s`]),
            ...(stats.tokensPerSecond === undefined ? [] : [`${stats.tokensPerSecond.toFixed(1)} tokens per second`]),
            ...(stats.cacheRate === undefined ? [] : [`${String(Math.round(stats.cacheRate * 100))}% of prompt tokens cached`]),
            ...(stats.failed > 0 ? [`${String(stats.failed)} failed`] : []),
        ];

        lines.push(`From Neore so far: ${parts.join(" · ")}.`);
    }

    if (stats.lastFailure) {
        const { at, cause, status } = stats.lastFailure;
        const minutes = Math.max(0, Math.round((now - at) / 60_000));

        lines.push(`Last failure ${count(minutes, "minute")} ago${status === undefined ? "" : ` (HTTP ${String(status)})`}: ${ADVICE[cause]}`);
    }

    return lines;
};

const modelLine = ({ contextWindow, id, loaded, vision }: ServerModel): string => {
    const facts = [
        ...(contextWindow === undefined ? [] : [`${contextWindow.toLocaleString("en")} tokens`]),
        ...(vision === true ? ["reads images"] : []),
        ...(loaded === true ? ["loaded"] : []),
    ];

    return facts.length === 0 ? id : `${id} (${facts.join(", ")})`;
};

export const modelLines = (models: ReadonlyArray<ServerModel>): string[] => [
    ...models.slice(0, SHOWN_MODELS).map((model) => modelLine(model)),
    ...(models.length > SHOWN_MODELS ? [`and ${count(models.length - SHOWN_MODELS, "more model")}`] : []),
];

/** Every model a linked agent could use, by server. What it is linked to is in the list also while its server says nothing. */
export const linkChoices = (servers: ReadonlyArray<ServerUse>, linked: AgentLinkView["link"]): { link: { model: string; serverId: string }; name: string }[] => {
    const choices = servers.flatMap(({ id, name, probe }) =>
        probe?.state === "ready"
            ? probe.models.map((model) => {
                  return { link: { model: model.id, serverId: id }, name: `${name}: ${model.id}` };
              })
            : [],
    );

    if (linked && choices.every(({ link }) => link.model !== linked.model || link.serverId !== linked.serverId)) {
        const name = servers.find(({ id }) => id === linked.serverId)?.name ?? "a removed server";

        choices.unshift({ link: linked, name: `${name}: ${linked.model}` });
    }

    return choices;
};

/** What an agent's link does now. */
export const linkLine = ({ link, taken }: AgentLinkView, { agentLinks, servers }: Pick<InferenceUseView, "agentLinks" | "servers">): string => {
    if (taken !== undefined) {
        return `It has its own ${taken} variable, which a link would replace. Remove that variable from the agent to link it.`;
    }

    if (link === undefined) {
        return "Not linked: it uses its own settings.";
    }

    if (!agentLinks.enabled) {
        return "Its link does nothing while the switch above is off: it uses its own settings.";
    }

    const server = servers.find(({ id }) => id === link.serverId);

    if (server === undefined) {
        return "Its server was removed. The agent does not start until you pick another server, or none.";
    }

    return server.probe?.state === "down"
        ? `Linked to ${server.name}, which is not reachable. Its turns wait until the server is back.`
        : `Linked to ${server.name} from its next session on. A running session keeps what it started with.`;
};
