/**
 * How a coding agent is told, at its launch, to use a linked server and nothing else. Every way is one the agent documents, and
 * none writes a file of the agent's: its own settings are the person's, and apply again once the link is gone. An agent gets a
 * loopback address and no key.
 *
 * Checked against the published agents (codex-acp 2.18.0, OpenCode 2.6.7, pi-acp 0.0.36 with Pi 1.11.0): each of these settings
 * beats the agent's own file, also one that names a cloud model.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** The coding agents that take a server at launch. */
export type LinkableProgram = "codex" | "opencode" | "pi";

export interface LinkedModel {
    contextWindow?: number;
    id: string;
    vision?: boolean;
}

/** What a server is called where an agent shows it. Never its name or address: an agent's list reaches the web app. */
const SERVER_NAME = "Linked server";
/** The provider's id in every agent's settings. */
const PROVIDER = "neore";
/** The loopback address asks for none, and each agent wants something in the field. */
const NO_KEY = "none";
/** For a server that does not say: small enough for a common local model, large enough for an agent's own instructions. */
const DEFAULT_CONTEXT = 32_768;
/** Longer than the wait for a server that is busy or down, so that wait ends first, with its reason. */
const IDLE_TIMEOUT_MS = 15 * 60_000;

const PACKAGES: ReadonlyMap<string, LinkableProgram> = new Map([
    ["codex-acp", "codex"],
    ["pi-acp", "pi"],
]);

const SEPARATOR = /[/\\]/u;

/** The names in a command line: each part of each path, without a package's version. A scope (`@owner`) is a name of its own. */
const namesIn = (words: ReadonlyArray<string>): string[] =>
    words
        .flatMap((word) => word.split(SEPARATOR))
        .map((name) => {
            const version = name.indexOf("@", 1);

            return version === -1 ? name : name.slice(0, version);
        });

/** Which agent a registered command starts, if it is one that can be linked. */
export const programOf = ({ args, command }: { args: ReadonlyArray<string>; command: string }): LinkableProgram | undefined => {
    const names = namesIn([command, ...args]);

    for (const name of names) {
        const program = PACKAGES.get(name);

        if (program) {
            return program;
        }
    }

    return namesIn([command]).at(-1) === "opencode" && args.includes("acp") ? "opencode" : undefined;
};

/** The variables a link sets. One the person set themselves under the same name would win or be lost: the link is refused then. */
export const LINK_VARIABLES: Readonly<Record<LinkableProgram, ReadonlyArray<string>>> = {
    codex: ["CODEX_CONFIG", "MODEL_PROVIDER"],
    opencode: ["OPENCODE_CONFIG_CONTENT"],
    pi: ["PI_ACP_PI_COMMAND"],
};

const codexVariables = (url: string, { contextWindow, id }: LinkedModel): Record<string, string> => {
    return {
        CODEX_CONFIG: JSON.stringify({
            model: id,
            ...(contextWindow !== undefined && { model_context_window: contextWindow }),
            model_provider: PROVIDER,
            model_providers: {
                [PROVIDER]: {
                    base_url: url,
                    name: SERVER_NAME,
                    // A request that may have run is not sent again by itself (`door.ts`).
                    request_max_retries: 0,
                    requires_openai_auth: false,
                    stream_idle_timeout_ms: IDLE_TIMEOUT_MS,
                    stream_max_retries: 0,
                    wire_api: "responses",
                },
            },
            // OpenAI's own search tool: another server refuses a request that offers it.
            web_search: "disabled",
        }),
        MODEL_PROVIDER: PROVIDER,
    };
};

/** A reply gets at most a quarter of the window: the rest holds the agent's instructions and the files it read. */
const outputLimit = (contextWindow: number): number => Math.min(32_000, Math.floor(contextWindow / 4));

const openCodeVariables = (url: string, { contextWindow = DEFAULT_CONTEXT, id, vision }: LinkedModel): Record<string, string> => {
    return {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
            // Without it a model of another provider could still be picked, in a chat or by one of OpenCode's own agents.
            enabled_providers: [PROVIDER],
            model: `${PROVIDER}/${id}`,
            provider: {
                [PROVIDER]: {
                    models: {
                        [id]: {
                            limit: { context: contextWindow, output: outputLimit(contextWindow) },
                            name: id,
                            ...(vision === true && { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } }),
                        },
                    },
                    name: SERVER_NAME,
                    npm: "@ai-sdk/openai-compatible",
                    options: { apiKey: NO_KEY, baseURL: url },
                },
            },
            small_model: `${PROVIDER}/${id}`,
        }),
    };
};

/** Runs the person's own `pi`, with one extension and the linked model in front of what the adapter asks for. */
const PI_COMMAND = `#!/bin/sh
# Written by Neore: starts Pi on the server this agent is linked to. Pi's own settings are not changed.
exec pi --extension "$(dirname "$0")/link.mjs" --model "$NEORE_LINK_MODEL_NAME" "$@"
`;

/**
 * Registers the linked server and keeps Pi on it. Pi lists the models of every account it knows, and a saved session restores the
 * model it had: another one is put back at once. Should one still be asked, its provider's address is a closed port of this
 * computer: a request hook could not stop it, since Pi sends the request also when the hook throws.
 */
const PI_EXTENSION = `// Written by Neore: the server this agent is linked to.
export default function link(pi) {
    const model = JSON.parse(process.env.NEORE_LINK_MODEL);
    const closed = new Set();
    const hold = async (_event, ctx) => {
        for (const provider of new Set(ctx.modelRegistry.getAll().map((known) => known.provider))) {
            if (provider !== "${PROVIDER}" && !closed.has(provider)) {
                closed.add(provider);
                pi.registerProvider(provider, { baseUrl: "http://127.0.0.1:1" });
            }
        }

        const own = ctx.model?.provider === "${PROVIDER}" ? undefined : ctx.modelRegistry.find("${PROVIDER}", model.id);

        if (own) {
            await pi.setModel(own);
        }
    };

    pi.registerProvider("${PROVIDER}", {
        api: "openai-completions",
        apiKey: "${NO_KEY}",
        baseUrl: process.env.NEORE_LINK_URL,
        models: [model],
        name: "${SERVER_NAME}",
    });
    pi.on("session_start", hold);
    pi.on("model_select", hold);
    pi.on("before_agent_start", hold);
}
`;

const writePiFiles = (folder: string): string => {
    const command = path.join(folder, "pi-linked");

    mkdirSync(folder, { mode: 0o700, recursive: true });
    writeFileSync(path.join(folder, "link.mjs"), PI_EXTENSION, { mode: 0o600 });
    writeFileSync(command, PI_COMMAND, { mode: 0o700 });
    // The mode above is only for a new file.
    chmodSync(command, 0o700);

    return command;
};

const piVariables = (url: string, { contextWindow = DEFAULT_CONTEXT, id, vision }: LinkedModel, folder: string): Record<string, string> => {
    return {
        NEORE_LINK_MODEL: JSON.stringify({
            contextWindow,
            cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 },
            id,
            input: vision === true ? ["text", "image"] : ["text"],
            maxTokens: outputLimit(contextWindow),
            name: id,
            reasoning: false,
        }),
        NEORE_LINK_MODEL_NAME: `${PROVIDER}/${id}`,
        NEORE_LINK_URL: url,
        PI_ACP_PI_COMMAND: writePiFiles(folder),
    };
};

/** What the agent's environment gets on top of the core's. `folder` is where Pi's two small files are written. */
export const linkVariables = (program: LinkableProgram, url: string, model: LinkedModel, folder: string): Record<string, string> => {
    switch (program) {
        case "codex": {
            return codexVariables(url, model);
        }
        case "opencode": {
            return openCodeVariables(url, model);
        }
        default: {
            return piVariables(url, model, folder);
        }
    }
};
