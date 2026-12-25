/**
 * Inference servers as the rest of the app uses them: the registry, one line per server, the request log and the door for
 * Neore's chats. Built once by the device module; nothing runs, listens or asks while the person has the feature off.
 */
import { CHAT_PATH, Door } from "./door";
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
    servers: ServerUse[];
}

export interface InferenceHostOptions {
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

    public readonly router: Router;

    public constructor(options: InferenceHostOptions) {
        this.#options = options;
        this.router = new Router({ servers: options.servers });
    }

    public view(): InferenceUseView {
        const { log, servers } = this.#options;
        const view = servers.view();

        return {
            ...view,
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
            this.close();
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

    /** Ends every chat request under way. The app is quitting, or the person took the servers back. */
    public close(): void {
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
            targetOf: (pathname) => {
                const [, serverId, path] = CHAT_PATH.exec(pathname) ?? [];

                return serverId !== undefined && path !== undefined && servers.areChatsOffered ? { path, priority: "chat", serverId } : undefined;
            },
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
                    this.close();
                }

                throw error;
            }
        };

        this.#door = door;
        this.#opening = open();

        return await this.#opening;
    }
}
