/**
 * Coding agents linked to a registered server. A link is this computer's own choice, made in the device window; it holds the
 * server's id and a model, never an address or a key, and Neore's backend learns only that a turn ran on a linked server.
 *
 * A linked agent is started with a loopback address (`agent-launch.ts`) and nothing else to talk to: its requests come through one
 * door, take their place behind the chats, and wait while the server is down. They never go to the cloud instead. A link that
 * cannot be honoured stops the start, for the same reason.
 */
import { randomUUID } from "node:crypto";

import { servesModel } from "@neore/ai/models";

import type { AgentProgram } from "../acp/types";
import { StateFile } from "../state-file";
import type { LinkableProgram, LinkedModel } from "./agent-launch";
import { LINK_VARIABLES, linkableOf, linkVariables } from "./agent-launch";
import { lanRequest } from "./client";
import type { Target } from "./door";
import { Door } from "./door";
import type { RequestLog } from "./log";
import type { InferenceServers } from "./registry";
import type { Router } from "./router";
import type { SessionLink, StoredLink } from "./session-link";
import { LinkedSession } from "./session-link";

const ROUTE_CHECK_TIMEOUT_MS = 5000;
const NOT_FOUND = 404;

/** `/<session>/v1/…` at the agents' door. */
const SESSION_PATH = /^\/([\da-f-]{36})(\/v1\/.+)$/u;

interface StoredLinks {
    enabled: boolean;
    links: Record<string, StoredLink>;
}

/** An agent as the core's list has it. */
export interface LinkableAgent {
    /** Names of the variables the person set for it. */
    envNames: ReadonlyArray<string>;
    key: string;
    label: string;
    program: AgentProgram | null;
}

export interface AgentLinkView {
    key: string;
    label: string;
    link?: StoredLink;
    /** A variable the person set that a link would have to replace. */
    taken?: string;
}

export interface AgentLinksView {
    /** The agents on this computer that can be linked. */
    agents: AgentLinkView[];
    enabled: boolean;
}

export interface LinkedStart {
    /** On top of the core's environment, over it where a name is in both. */
    env: Record<string, string>;
    link: SessionLink;
}

export interface AgentLinksOptions {
    agents: () => LinkableAgent[];
    /** `<userData>/agent-links.json`. */
    file: string;
    log: Pick<RequestLog, "add">;
    now?: () => number;
    /** Where Pi's two small files are written. */
    piFolder: string;
    router: Router;
    servers: InferenceServers;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const isStoredLink = (value: unknown): value is StoredLink => {
    const link = value as Partial<StoredLink> | null;

    return typeof link?.model === "string" && typeof link.serverId === "string";
};

/** A file that is missing or damaged reads as no links and the switch off. */
const parseLinks = (text = ""): StoredLinks => {
    try {
        const { enabled, links } = JSON.parse(text) as { enabled?: unknown; links?: unknown };
        const entries = typeof links === "object" && links !== null ? Object.entries(links) : [];

        return { enabled: enabled === true, links: Object.fromEntries(entries.filter((entry): entry is [string, StoredLink] => isStoredLink(entry[1]))) };
    } catch {
        return { enabled: false, links: {} };
    }
};

interface OpenSession {
    link: LinkedSession;
    target: (path: string) => Target;
}

export class AgentLinks {
    #door: Door | undefined;

    #opening: Promise<number> | undefined;

    readonly #options: AgentLinksOptions;

    readonly #file: StateFile;

    readonly #sessions = new Map<string, OpenSession>();

    #stored: StoredLinks;

    public constructor(options: AgentLinksOptions) {
        this.#options = options;
        this.#file = new StateFile(options.file, { isPartial: true });
        this.#stored = parseLinks(this.#file.text);
    }

    public get isEnabled(): boolean {
        return this.#options.servers.isEnabled && this.#stored.enabled;
    }

    public view(): AgentLinksView {
        const { enabled, links } = this.#stored;

        return {
            agents: this.#options.agents().flatMap((agent) => {
                const program = linkableOf(agent);

                if (program === undefined) {
                    return [];
                }

                const link = links[agent.key];
                const taken = LINK_VARIABLES[program].find((name) => agent.envNames.includes(name));

                return [{ key: agent.key, label: agent.label, ...(link && { link }), ...(taken !== undefined && { taken }) }];
            }),
            enabled,
        };
    }

    /** Off keeps the links: they do nothing until it is on again. */
    public setEnabled(enabled: boolean): void {
        this.#save({ ...this.#stored, enabled });
    }

    /** Links an agent. It takes effect at its next session: one that runs keeps what it started with. */
    public async link(agentKey: string, serverId: string, model: string): Promise<void> {
        const { servers } = this.#options;

        if (!this.isEnabled) {
            throw new Error("turn on the use of these servers by coding agents first");
        }

        const { program, taken } = this.#requireAgent(agentKey);

        if (taken !== undefined) {
            throw new Error(`this agent has its own ${taken} variable, which a link would replace. Remove it from the agent first`);
        }

        await servers.refresh(serverId);

        const probe = await servers.probeOf(serverId);

        if (probe?.state !== "ready") {
            throw new Error("that server is not ready");
        }

        if (
            !servesModel(
                probe.models.map(({ id }) => id),
                model,
            )
        ) {
            throw new Error("that server does not serve this model");
        }

        if (program === "codex" && !(await this.#hasResponses(serverId))) {
            throw new Error("Codex needs a server with the Responses API (/v1/responses), and that one has none. Update the server, or link another agent");
        }

        this.#save({ ...this.#stored, links: { ...this.#stored.links, [agentKey]: { model, serverId } } });
    }

    public unlink(agentKey: string): void {
        this.#save({ ...this.#stored, links: Object.fromEntries(Object.entries(this.#stored.links).filter(([key]) => key !== agentKey)) });
    }

    /** Whether a start of this agent has to be given a server. With a lost file any agent without a link may have had one: {@link start} refuses it. */
    public isLinked(agentKey: string): boolean {
        return (this.isEnabled && this.#stored.links[agentKey] !== undefined) || this.#isUnknown(agentKey);
    }

    /** What a start of a linked agent gets, or `undefined` for one that is not linked. Throws rather than let the agent use the cloud. */
    public async start(agentKey: string): Promise<LinkedStart | undefined> {
        const { piFolder, servers } = this.#options;
        const link = this.#stored.links[agentKey];

        if (this.#isUnknown(agentKey)) {
            throw new Error("Neore could not read which server this agent is linked to, so it does not start: this computer's window in Neore says what to do");
        }

        if (link === undefined || !this.isLinked(agentKey)) {
            return undefined;
        }

        // The link outlives its server: dropped with it, the agent would go back to its own account without a word.
        if (servers.nameOf(link.serverId) === undefined) {
            throw new Error("the server this agent is linked to was removed on your computer: link the agent to another one, or unlink it");
        }

        const { program, taken } = this.#requireAgent(agentKey);

        if (taken !== undefined) {
            throw new Error(`this agent is linked to a server and has its own ${taken} variable: remove the variable or the link`);
        }

        const model = await this.#modelOf(link);
        const port = await this.#openDoor();
        const id = randomUUID();
        const session = new LinkedSession({
            link,
            now: this.#options.now,
            onClose: () => {
                this.#sessions.delete(id);
            },
            servers,
            sleep: this.#options.sleep,
        });

        this.#sessions.set(id, {
            link: session,
            target: (rest) => {
                const { turn } = session;

                return {
                    agent: {
                        model: link.model,
                        onEnd: (cause) => {
                            session.ended(cause, turn);
                        },
                        onWait: (isWaiting) => {
                            session.waits(isWaiting);
                        },
                        refusal: () => session.failure,
                    },
                    path: rest,
                    priority: "agent",
                    serverId: link.serverId,
                };
            },
        });

        return { env: linkVariables(program, `http://127.0.0.1:${String(port)}/${id}/v1`, model, piFolder), link: session };
    }

    /** The app is quitting. */
    public close(): void {
        this.#door?.close();
        this.#door = undefined;
        this.#opening = undefined;
    }

    #requireAgent(agentKey: string): { program: LinkableProgram; taken?: string } {
        const agent = this.#options.agents().find(({ key }) => key === agentKey);
        const program = agent && linkableOf(agent);

        if (agent === undefined || program === undefined) {
            throw new Error("that agent cannot be linked to a server");
        }

        const taken = LINK_VARIABLES[program].find((name) => agent.envNames.includes(name));

        return { program, ...(taken !== undefined && { taken }) };
    }

    /** What the server says about the model; a server that is down now says nothing, and the session waits for it at its first turn. */
    async #modelOf({ model, serverId }: StoredLink): Promise<LinkedModel> {
        const probe = await this.#options.servers.probeOf(serverId);
        const known = probe?.models.find(({ id }) => id === model);

        return {
            ...(known?.contextWindow !== undefined && { contextWindow: known.contextWindow }),
            id: model,
            ...(known?.vision === true && { vision: true }),
        };
    }

    /** Asked with an empty request, which runs nothing: a server without the route answers 404, one with it says what is missing. */
    async #hasResponses(serverId: string): Promise<boolean> {
        const endpoint = this.#options.servers.endpointOf(serverId);

        if (endpoint === undefined) {
            return false;
        }

        const answer = await lanRequest(endpoint, `${endpoint.baseUrl}/responses`, {
            body: Buffer.from("{}"),
            headers: { "content-type": "application/json" },
            method: "POST",
            signal: AbortSignal.timeout(ROUTE_CHECK_TIMEOUT_MS),
        });

        answer.resume();

        return answer.statusCode !== NOT_FOUND;
    }

    async #openDoor(): Promise<number> {
        if (this.#opening) {
            return await this.#opening;
        }

        const { log, now, router, servers } = this.#options;
        const door = new Door({
            endpointOf: (id) => servers.endpointOf(id),
            log: (entry) => {
                log.add(entry);
            },
            now,
            router,
            targetOf: (pathname) => {
                const [, id, rest] = SESSION_PATH.exec(pathname) ?? [];

                return id === undefined || rest === undefined ? undefined : this.#sessions.get(id)?.target(rest);
            },
        });

        this.#door = door;
        this.#opening = door.open();

        try {
            return await this.#opening;
        } catch (error) {
            this.close();

            throw error;
        }
    }

    /** The links are lost and this agent, which has none now, may have had one; or it has one and its server is among what was lost. */
    #isUnknown(agentKey: string): boolean {
        const { agents, servers } = this.#options;
        const link = this.#stored.links[agentKey];

        if (link === undefined) {
            return this.#file.isLost && agents().some((agent) => agent.key === agentKey && linkableOf(agent) !== undefined);
        }

        return this.#stored.enabled && servers.isLost && (!servers.isEnabled || servers.nameOf(link.serverId) === undefined);
    }

    #save(stored: StoredLinks): void {
        this.#file.write(JSON.stringify(stored, undefined, 2));
        this.#stored = stored;
    }
}
