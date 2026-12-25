/**
 * The live arms: real agents the owner names in a JSON file. Nothing here knows any third-party agent's command line, and nothing is
 * started by accident: the entry point asks for the file, a run budget and a cost budget before it spends anything.
 *
 * A third-party agent is a command the file names; the run starts it from that command, not through the core's start path:
 *
 * ```json
 * { "agents": [{ "id": "agent-one", "label": "Agent one", "command": "/path/to/agent", "args": ["--acp"], "envNames": ["SOME_API_KEY"] }] }
 * ```
 *
 * `envNames` lists variable NAMES; the values are read from this process's environment and handed to that agent only. A start
 * path must be one the host already trusts: use the command the registry install or the app's own registration produced.
 *
 * Neore's own agent is `"kind": "first-party"`: the run starts it through the core's spawn plan (`first-party.ts`), with a model
 * route the file names. `keyEnv` is the NAME of the variable of this process that holds the key; the key itself is never in the file.
 * `price` is in US dollars per million tokens: it is how the agent works out the dollar cost the eval needs.
 *
 * ```json
 * { "agents": [{ "id": "neore", "kind": "first-party", "route": { "provider": "anthropic", "model": "a-model-id", "keyEnv": "MY_KEY", "price": [3, 15] } }] }
 * ```
 *
 * An entry may name `"arms": ["s4a"]` (`arms.ts`): the same route with an arm switched on, to be compared with the entry without it (`EVAL_ACP_COMPARE`).
 */
import { parseArms } from "./arms";
import { BASE_ENV_NAMES, pickEnv } from "./env";
import type { FirstPartyRoute, FirstPartySettings, FirstPartySpec, Provider } from "./first-party";
import { EFFORTS, firstPartyArm } from "./first-party";
import type { EvalArm } from "./runner";
import { isStringArray } from "./tasks";

export interface LiveAgent {
    args: string[];
    command: string;
    /** Names of the environment variables the agent is given (its API key, for one). Values never appear in a file or a log. */
    envNames: string[];
    id: string;
    label?: string;
}

/** An entry of the agents file: a command (third-party) or Neore's own agent. */
export type LiveEntry = FirstPartySpec | LiveAgent;

const isFirstPartySpec = (entry: LiveEntry): entry is FirstPartySpec => "kind" in entry && entry.kind === "first-party";

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;
// Upper case only: a key pasted by mistake (lower case, hyphens, mixed case) is not a variable name, and is refused without being echoed.
const VARIABLE_NAME = /^[A-Z][\dA-Z_]{0,63}$/u;
const MODEL = /^[\w./:@+-]{1,200}$/u;
const BASE_URL = /^https?:\/\/[^\s#?@]+$/u;

/** Two amounts of US dollars per million tokens, both above zero. */
const isPricePair = (price: unknown): price is [number, number] =>
    Array.isArray(price) && price.length === 2 && price.every((entry) => typeof entry === "number" && Number.isFinite(entry) && entry > 0);

/** `[input, output]` US dollars per million tokens, both above zero: without a price the agent reports no cost and the run stops. */
const priceOf = (id: string, price: unknown): FirstPartyRoute["price"] => {
    if (!isPricePair(price)) {
        throw new Error(`${id}: route.price is [input, output] in US dollars per million tokens, both above zero: without a price the agent reports no cost and the run stops`);
    }

    return { inputPerMillion: price[0], outputPerMillion: price[1] };
};

/** `[read, write]` US dollars per million tokens, or nothing for a route that names none. */
const cachePriceOf = (id: string, price: unknown): FirstPartyRoute["cachePrice"] => {
    if (price === undefined) {
        return undefined;
    }

    if (!isPricePair(price)) {
        throw new Error(`${id}: route.cachePrice is [read, write] in US dollars per million tokens, both above zero`);
    }

    return { readPerMillion: price[0], writePerMillion: price[1] };
};

const recordOf = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;

const parseRoute = (id: string, value: unknown): FirstPartyRoute => {
    const route = recordOf(value);
    const { baseUrl, keyEnv, model, price, provider } = route;

    if (provider !== "anthropic" && provider !== "openai") {
        throw new Error(`${id}: route.provider is "anthropic" or "openai"`);
    }

    if (typeof model !== "string" || !MODEL.test(model)) {
        throw new Error(`${id}: route.model is a model id`);
    }

    const priced = priceOf(id, price);
    const cachePrice = cachePriceOf(id, route.cachePrice);

    if (keyEnv !== undefined && (typeof keyEnv !== "string" || !VARIABLE_NAME.test(keyEnv))) {
        throw new Error(`${id}: route.keyEnv is the NAME of an environment variable (upper case letters, digits and _), never the key`);
    }

    if (provider === "anthropic" && keyEnv === undefined) {
        throw new Error(`${id}: an anthropic route needs route.keyEnv`);
    }

    if (baseUrl !== undefined && (typeof baseUrl !== "string" || !BASE_URL.test(baseUrl))) {
        throw new Error(`${id}: route.baseUrl is an http(s) address with no login, query or fragment`);
    }

    // The agent offers OpenAI only with a key or an address of its own: a route with neither would start and then find no model.
    if (provider === "openai" && keyEnv === undefined && baseUrl === undefined) {
        throw new Error(`${id}: an openai route needs route.keyEnv or route.baseUrl`);
    }

    return {
        ...(baseUrl !== undefined && { baseUrl }),
        ...(cachePrice !== undefined && { cachePrice }),
        ...(keyEnv !== undefined && { keyEnv }),
        model,
        price: priced,
        provider: provider as Provider,
    };
};

export const parseLiveAgents = (text: string): LiveEntry[] => {
    const parsed = JSON.parse(text) as { agents?: unknown };

    if (!Array.isArray(parsed.agents) || parsed.agents.length === 0) {
        throw new Error('the agents file needs a non-empty "agents" list');
    }

    const seen = new Set<string>();

    return parsed.agents.map((entry: unknown): LiveEntry => {
        const agent = entry as Partial<LiveAgent> & { arms?: unknown; kind?: unknown; route?: unknown };

        if (typeof agent.id !== "string" || !ID.test(agent.id) || seen.has(agent.id)) {
            throw new Error("every agent needs a unique id of 1 to 40 characters from a-z, 0-9 and -");
        }

        seen.add(agent.id);

        if (agent.kind === "first-party") {
            const arms = parseArms(agent.arms, agent.id);
            const { effort } = agent as { effort?: unknown };

            if (effort !== undefined && EFFORTS.every((known) => known !== effort)) {
                throw new Error(`${agent.id}: effort is ${EFFORTS.join(", ")} (or left out for the agent's default)`);
            }

            return { ...(arms.length > 0 && { arms }), ...(effort !== undefined && { effort: effort as FirstPartySpec["effort"] }), id: agent.id, kind: "first-party", ...(typeof agent.label === "string" && { label: agent.label }), route: parseRoute(agent.id, agent.route) };
        }

        if (agent.kind !== undefined) {
            throw new Error(`${agent.id}: kind is "first-party", or left out for a command`);
        }

        if ((agent as { effort?: unknown }).effort !== undefined) {
            throw new Error(`${agent.id}: effort is a setting of Neore's own agent; a command entry has none`);
        }

        if (agent.arms !== undefined) {
            throw new Error(`${agent.id}: arms are features of Neore's own agent; a command entry has none`);
        }

        if (typeof agent.command !== "string" || agent.command === "" || !isStringArray(agent.args ?? []) || !isStringArray(agent.envNames ?? [])) {
            throw new Error(`${agent.id}: command, args and envNames must be a string, a list of strings and a list of strings`);
        }

        return {
            args: agent.args ?? [],
            command: agent.command,
            envNames: agent.envNames ?? [],
            id: agent.id,
            ...(typeof agent.label === "string" && { label: agent.label }),
        };
    });
};

/** The arm for one third-party agent. Fails now, before any run, when a named variable is not set. */
export const liveArm = (agent: LiveAgent, environment: NodeJS.ProcessEnv = process.env): EvalArm => {
    const missing = agent.envNames.filter((name) => (environment[name] ?? "") === "");

    if (missing.length > 0) {
        throw new Error(`${agent.id}: the environment variable ${missing.join(", ")} is not set`);
    }

    const env = pickEnv([...BASE_ENV_NAMES, ...agent.envNames], environment);

    return {
        describe: () => {
            return { id: agent.id, kind: "command", label: agent.label ?? agent.id };
        },
        id: agent.id,
        kind: "command",
        label: agent.label ?? agent.id,
        spawn: ({ workdir }) => {
            return {
                dispose: () => {},
                plan: { args: agent.args, command: agent.command, cwd: workdir, env, firstParty: false, gatewayRoute: false, scratch: false, secretNames: agent.envNames },
            };
        },
    };
};

/** The arm of an entry of the agents file. */
export const armOf = (entry: LiveEntry, settings: FirstPartySettings, environment: NodeJS.ProcessEnv = process.env): EvalArm =>
    isFirstPartySpec(entry)
        ? firstPartyArm({ ...settings, ...(entry.arms !== undefined && { arms: entry.arms }), ...(entry.effort !== undefined && { effort: entry.effort }), id: entry.id, ...(entry.label !== undefined && { label: entry.label }), route: entry.route }, environment)
        : liveArm(entry, environment);
