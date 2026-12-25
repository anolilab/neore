/**
 * Inference servers as the rest of the app uses them: the registry, one line per server, the request log and the door for
 * Neore's chats. Built once by the device module; nothing runs, listens or asks while the person has the feature off.
 */
import { Door, pageTargetOf } from "./door";
import type { AgentLinksOptions, AgentLinksView } from "./links";
import { AgentLinks } from "./links";
import type { RequestLog, ServerStats } from "./log";
import type { InferenceServers, InferenceView, ServerView } from "./registry";
import { Router } from "./router";

/** What the site learns of the servers offered to chats: no address, no key. */
export interface ChatServers {
    /** The loopback origin the servers are reached through; `/s/<id>/v1` below it is a server's base URL. */
    origin: string;
    servers: { id: string; models: string[]; name: string }[];
}

export interface ServerUse extends ServerView {
    /** What this app has running and waiting there now. */
    line: { active: number; waiting: number };
    stats: ServerStats;
}

export interface InferenceUseView extends InferenceView {
    /** The coding agents of this computer and the servers they are linked to. */
    agentLinks: AgentLinksView;
    servers: ServerUse[];
}

export interface InferenceHostOptions {
    links: Pick<AgentLinksOptions, "agents" | "file" | "piFolder">;
    log: RequestLog;
    servers: InferenceServers;
    /** The site's origin: the only pages the chat door lets in. */
    siteOrigin: string;
}

export class InferenceHost {
    #door: Door | undefined;

    /** The opening under way or done, so two callers share one door. */
    #opening: Promise<number> | undefined;

    readonly #options: InferenceHostOptions;

    public readonly links: AgentLinks;

    public readonly router: Router;

    public constructor(options: InferenceHostOptions) {
        this.#options = options;
        this.router = new Router({ servers: options.servers });
        this.links = new AgentLinks({ ...options.links, log: options.log, router: this.router, servers: options.servers });
    }

    public view(): InferenceUseView {
        const { log, servers } = this.#options;
        const view = servers.view();

        return {
            ...view,
            agentLinks: this.links.view(),
            servers: view.servers.map((server) => {
                return { ...server, line: this.router.lineOf(server.id), stats: log.statsOf(server.id) };
            }),
        };
    }

    /** Something about the servers changed: a new limit lets waiting requests in at once. */
    public changed(): void {
        this.router.applyLimits();
    }

    /** Opens or closes the chat door as the person's switches say. Called at start and after each change in the window. */
    public async sync(): Promise<void> {
        if (this.#options.servers.areChatsOffered) {
            await this.#openDoor();
        } else {
            this.#closeDoor();
        }
    }

    /** The servers for the site's model settings, or `null` while the person offers none. */
    public async chatServers(): Promise<ChatServers | null> {
        const { servers } = this.#options;

        if (!servers.areChatsOffered) {
            return null;
        }

        const port = await this.#openDoor();
        const listed = await Promise.all(
            servers.view().servers.map(async ({ id, name }) => {
                const probe = await servers.probeOf(id);

                return { id, models: (probe?.models ?? []).map((model) => model.id), name };
            }),
        );

        return { origin: `http://127.0.0.1:${String(port)}`, servers: listed };
    }

    /** The app is quitting. */
    public close(): void {
        this.#closeDoor();
        this.links.close();
    }

    /** Ends every chat request under way. */
    #closeDoor(): void {
        this.#door?.close();
        this.#door = undefined;
        this.#opening = undefined;
    }

    async #openDoor(): Promise<number> {
        if (this.#opening) {
            return await this.#opening;
        }

        const { log, servers, siteOrigin } = this.#options;
        const door = new Door({
            endpointOf: (id) => servers.endpointOf(id),
            log: (entry) => {
                log.add(entry);
            },
            origin: siteOrigin,
            router: this.router,
            targetOf: (pathname) => (servers.areChatsOffered ? pageTargetOf(pathname) : undefined),
        });

        const open = async (): Promise<number> => {
            try {
                const port = await door.open(servers.chatPort);

                // Kept, so an endpoint saved in the account still points here after a restart.
                servers.keepChatPort(port);

                return port;
            } catch (error) {
                door.close();

                // The next caller tries again. Another door may be here already, opened after this one was closed.
                if (this.#door === door) {
                    this.#closeDoor();
                }

                throw error;
            }
        };

        this.#door = door;
        this.#opening = open();

        return await this.#opening;
    }
}
