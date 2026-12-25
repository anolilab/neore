/**
 * The inference servers a person registered on this computer: where each one is, its key, and what it last said about itself.
 * Everything stays here. The Neore backend and the site never learn an address or a key; the site learns a server's name and
 * models only once the person offers it to their chats (`chats`).
 *
 * The whole feature is behind `enabled`, off until the person turns it on in this window: nothing is stored, asked or searched
 * for before that.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import path from "node:path";

import { servesModel } from "@neore/ai/models";

import { parseServerAddress } from "./address";
import type { ServerEndpoint } from "./client";
import type { FoundServer, Network } from "./find";
import { findServers, networksOf } from "./find";
import type { ServerProbe } from "./probe";
import { probeServer } from "./probe";

export const MAX_SERVERS = 16;
export const MAX_NAME_LENGTH = 60;
export const MAX_KEY_LENGTH = 4096;
/** Model ids kept per server, to recognise it when it moved to another address. */
const MAX_KEPT_MODELS = 20;
/** vLLM batches on its own and takes many at once; beyond this the wait is better spent here, where a chat goes first. */
const VLLM_LIMIT = 16;

export const MAX_LIMIT = 64;
/** A probe older than this no longer says what the server is like now. */
export const FRESH_MS = 30_000;

/** Encrypts a key with the operating system's own secret storage. */
export interface KeyVault {
    decrypt: (sealed: string) => string;
    encrypt: (key: string) => string;
    /** Whether this system has real secret storage; without it no key is kept. */
    isAvailable: () => boolean;
}

interface StoredServer {
    baseUrl: string;
    /** The registered server that takes over while this one is down. */
    fallbackId?: string;
    id: string;
    /** The key, sealed by the vault. */
    key?: string;
    /** How many requests it gets at once, when the person set it. */
    limit?: number;
    /** What the server last served. */
    models: string[];
    name: string;
}

interface StoredRegistry {
    /** The loopback port of the chat door, kept so saved endpoints still find it. */
    chatPort?: number;
    /** The person offers the servers to their Neore chats in this app's main window. */
    chats: boolean;
    enabled: boolean;
    servers: StoredServer[];
}

export interface ServerView {
    baseUrl: string;
    fallbackId?: string;
    hasKey: boolean;
    id: string;
    /** Whether `probe` is recent enough to speak for now. */
    isFresh: boolean;
    /** How many requests it gets at once. */
    limit: number;
    /** Whether the person set `limit`; else it follows what the server reports. */
    limitIsSet: boolean;
    name: string;
    probe?: ServerProbe;
}

export interface InferenceView {
    chats: boolean;
    enabled: boolean;
    /** Whether this system can keep a key. */
    keysAvailable: boolean;
    /** The networks a search would ask, as shown to the person. */
    networks: string[];
    servers: ServerView[];
}

/** A server the search found, and the registered one it is, when it serves what that one did or sits at its address. */
export interface FoundView extends FoundServer {
    known?: { id: string; name: string };
}

export interface ServerInput {
    address: string;
    key?: string;
    name: string;
}

export interface ServerChange {
    address?: string;
    /** Another registered server; `null` for none. */
    fallbackId?: string | null;
    /** A new key; `""` removes the one kept. */
    key?: string;
    /** Requests at once; `null` follows what the server reports. */
    limit?: number | null;
    name?: string;
}

export interface InferenceServersOptions {
    confirm: (question: { accept: string; detail: string; message: string }) => Promise<boolean>;
    file: string;
    find?: typeof findServers;
    interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
    now?: () => number;
    onChange: () => void;
    probe?: typeof probeServer;
    vault: KeyVault;
}

const isStoredServer = (value: unknown): value is StoredServer => {
    const server = value as Partial<StoredServer> | null;

    return (
        typeof server?.id === "string" &&
        typeof server.name === "string" &&
        typeof server.baseUrl === "string" &&
        Array.isArray(server.models) &&
        (server.fallbackId === undefined || typeof server.fallbackId === "string") &&
        (server.key === undefined || typeof server.key === "string") &&
        (server.limit === undefined || typeof server.limit === "number")
    );
};

/** A file that is missing or damaged reads as the feature being off, never as an error at start. */
const readRegistry = (file: string): StoredRegistry => {
    try {
        const stored = JSON.parse(readFileSync(file, "utf8")) as { chatPort?: unknown; chats?: unknown; enabled?: unknown; servers?: unknown };

        return {
            ...(typeof stored.chatPort === "number" && { chatPort: stored.chatPort }),
            chats: stored.chats === true,
            enabled: stored.enabled === true,
            servers: Array.isArray(stored.servers) ? stored.servers.filter((server) => isStoredServer(server)) : [],
        };
    } catch {
        return { chats: false, enabled: false, servers: [] };
    }
};

/** Written beside the file and moved over it, so a crash leaves the old one whole. Readable by this account only. */
const writeRegistry = (file: string, registry: StoredRegistry): void => {
    const draft = `${file}.tmp`;

    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(draft, JSON.stringify(registry, undefined, 2), { mode: 0o600 });
    renameSync(draft, file);
};

/** A name for a server the person gave none. Never its address: the site learns the name, and saves it in the account. */
const freeName = (servers: ReadonlyArray<StoredServer>): string => {
    const taken = new Set(servers.map(({ name }) => name));
    let number = 1;

    while (taken.has(`Model server ${String(number)}`)) {
        number += 1;
    }

    return `Model server ${String(number)}`;
};

const cleanName = (name: string, fallback: string): string => {
    const clean = name
        .replaceAll(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, MAX_NAME_LENGTH);

    return clean === "" ? fallback : clean;
};

export class InferenceServers {
    readonly #options: InferenceServersOptions;

    readonly #probes = new Map<string, ServerProbe>();

    /** Raised when a server's address or key changes or it goes: an answer from before says nothing about it. */
    readonly #revisions = new Map<string, number>();

    /** The probe under way for a server at its revision: a second question while one runs takes its answer. */
    readonly #running = new Map<string, Promise<ServerProbe | undefined>>();

    #registry: StoredRegistry;

    #search: AbortController | undefined;

    public constructor(options: InferenceServersOptions) {
        this.#options = options;
        this.#registry = readRegistry(options.file);
    }

    public get isEnabled(): boolean {
        return this.#registry.enabled;
    }

    public view(): InferenceView {
        const { chats, enabled, servers } = this.#registry;

        return {
            chats,
            enabled,
            keysAvailable: this.#options.vault.isAvailable(),
            networks: this.#networks().map(({ label }) => label),
            servers: servers.map(({ baseUrl, fallbackId, id, key, limit, name }) => {
                const probe = this.#probes.get(id);

                return {
                    baseUrl,
                    ...(fallbackId !== undefined && { fallbackId }),
                    hasKey: key !== undefined,
                    id,
                    isFresh: this.#isFresh(probe),
                    limit: this.limitOf(id),
                    limitIsSet: limit !== undefined,
                    name,
                    ...(probe && { probe }),
                };
            }),
        };
    }

    /** Whether the person's Neore chats in this app may use the servers. */
    public get areChatsOffered(): boolean {
        return this.isEnabled && this.#registry.chats;
    }

    public get chatPort(): number | undefined {
        return this.#registry.chatPort;
    }

    public keepChatPort(chatPort: number): void {
        if (chatPort !== this.#registry.chatPort) {
            this.#save({ ...this.#registry, chatPort });
        }
    }

    public setChats(chats: boolean): void {
        this.#requireEnabled();
        this.#save({ ...this.#registry, chats });
    }

    /** How many requests a server gets at once: what the person set, else what it says it takes, else one. */
    public limitOf(id: string): number {
        const set = this.#registry.servers.find((server) => server.id === id)?.limit;
        const probe = this.#probes.get(id);

        return set ?? probe?.load?.slots ?? (probe?.kind === "vLLM" ? VLLM_LIMIT : 1);
    }

    /** The server that takes over for `id`, while it is still registered. */
    public fallbackOf(id: string): string | undefined {
        const fallbackId = this.#registry.servers.find((server) => server.id === id)?.fallbackId;

        return this.#registry.servers.some((server) => server.id === fallbackId) ? fallbackId : undefined;
    }

    public nameOf(id: string): string | undefined {
        return this.#registry.servers.find((server) => server.id === id)?.name;
    }

    /** Off keeps the list, so turning it on again finds it; nothing reads it meanwhile. */
    public setEnabled(enabled: boolean): void {
        this.#search?.abort();

        if (!enabled) {
            for (const { id } of this.#registry.servers) {
                this.#outdate(id);
            }
        }

        this.#save({ ...this.#registry, enabled });
    }

    /** Registers a server and asks it at once, so the window shows whether it was the right address. */
    public async add({ address, key, name }: ServerInput): Promise<string> {
        this.#requireEnabled();

        const { servers } = this.#registry;

        if (servers.length >= MAX_SERVERS) {
            throw new Error(`at most ${String(MAX_SERVERS)} servers can be kept`);
        }

        const baseUrl = parseServerAddress(address);

        if (servers.some((server) => server.baseUrl === baseUrl)) {
            throw new Error("that server is already in the list");
        }

        const id = randomUUID();
        const sealed = key === undefined || key === "" ? undefined : this.#seal(key);

        this.#save({
            ...this.#registry,
            servers: [...servers, { baseUrl, id, models: [], name: cleanName(name, freeName(servers)), ...(sealed !== undefined && { key: sealed }) }],
        });
        await this.refresh(id);

        return id;
    }

    /** Changes a server. Its kept key goes to a new address only after the person agrees: it may be another machine. */
    public async update(id: string, change: ServerChange): Promise<void> {
        this.#requireEnabled();

        const { fallbackId, limit } = change;
        const baseUrl = change.address === undefined ? undefined : parseServerAddress(change.address);
        const newKey = change.key === undefined || change.key === "" ? undefined : this.#seal(change.key);

        this.#checkChange(id, baseUrl, fallbackId);

        const { baseUrl: oldUrl, key: keptKey, name } = this.#require(id);
        const hasMoved = baseUrl !== undefined && baseUrl !== oldUrl;

        if (hasMoved && keptKey !== undefined && change.key === undefined) {
            const hasAgreed = await this.#options.confirm({
                accept: "Use this address",
                detail: `The key kept for ${name} will be sent to ${baseUrl} from now on.`,
                message: `Move ${name} to a new address?`,
            });

            if (!hasAgreed) {
                return;
            }

            // The question may have been open while the list changed.
            this.#checkChange(id, baseUrl, fallbackId);
        }

        this.#replace(id, (current) => {
            const nextFallback = fallbackId === undefined ? current.fallbackId : (fallbackId ?? undefined);
            const nextLimit = limit === undefined ? current.limit : (limit ?? undefined);
            const nextKey = change.key === undefined ? current.key : newKey;

            return {
                baseUrl: baseUrl ?? current.baseUrl,
                ...(nextFallback !== undefined && { fallbackId: nextFallback }),
                id,
                ...(nextKey !== undefined && { key: nextKey }),
                ...(nextLimit !== undefined && { limit: nextLimit }),
                models: current.models,
                name: change.name === undefined ? current.name : cleanName(change.name, current.name),
            };
        });

        if (hasMoved || change.key !== undefined) {
            this.#outdate(id);
            await this.refresh(id);
        }
    }

    /** Forgets a server with its key. */
    public remove(id: string): void {
        this.#outdate(id);
        this.#save({
            ...this.#registry,
            servers: this.#registry.servers
                .filter((server) => server.id !== id)
                .map((server) => {
                    const { fallbackId, ...rest } = server;

                    return fallbackId === id ? rest : server;
                }),
        });
    }

    /** Asks one server how it is, or every one. */
    public async refresh(id?: string): Promise<void> {
        if (this.isEnabled) {
            await Promise.all(this.#registry.servers.filter((server) => id === undefined || server.id === id).map(async (server) => await this.#ask(server)));
        }
    }

    /** What the server is like now: the last answer while it is fresh, else a new one. */
    public async probeOf(id: string): Promise<ServerProbe | undefined> {
        const probe = this.#probes.get(id);

        if (this.#isFresh(probe)) {
            return probe;
        }

        const server = this.isEnabled ? this.#registry.servers.find((entry) => entry.id === id) : undefined;

        return server && (await this.#ask(server));
    }

    /** Where to send a request for a server, with its key. For this process only. */
    public endpointOf(id: string): ServerEndpoint | undefined {
        const server = this.isEnabled ? this.#registry.servers.find((entry) => entry.id === id) : undefined;

        if (server === undefined) {
            return undefined;
        }

        try {
            return { baseUrl: server.baseUrl, ...(server.key !== undefined && { key: this.#options.vault.decrypt(server.key) }) };
        } catch {
            // The system's secret storage was reset, or the file came from another computer. Asked without a key, the server says
            // it wants one, and the window offers to enter it again.
            return { baseUrl: server.baseUrl };
        }
    }

    /**
     * Searches this computer and its networks, after a native question that names them; `null` when declined. `id` names a server
     * that no longer answers: its port is asked too.
     */
    public async find(id?: string): Promise<FoundView[] | null> {
        this.#requireEnabled();

        const networks = this.#networks();
        const lost = id === undefined ? undefined : this.#require(id);
        const hasAgreed = await this.#options.confirm({
            accept: "Search",
            detail: `${["This computer", ...networks.map(({ label }) => label)].join("\n")}\n\nEach address is asked on the usual ports of Ollama, LM Studio, llama.cpp and vLLM whether a model server is there. No key is sent.`,
            message: "Search these networks for model servers?",
        });

        if (!hasAgreed) {
            return null;
        }

        this.#search?.abort();

        const search = new AbortController();

        this.#search = search;

        const lostPort = lost === undefined ? undefined : Number(new URL(lost.baseUrl).port);
        const found = await (this.#options.find ?? findServers)({ networks, signal: search.signal, ...(lostPort && { ports: [lostPort] }) });

        return found.map((server) => {
            const known = this.#recognise(server, lost);

            return { ...server, ...(known && { known: { id: known.id, name: known.name } }) };
        });
    }

    /** The registered server at that address, else the lost one when this serves a model it did. */
    #recognise(found: FoundServer, lost: StoredServer | undefined): StoredServer | undefined {
        const sameAddress = this.#registry.servers.find((server) => server.baseUrl === found.baseUrl);

        return sameAddress ?? (lost?.models.some((model) => servesModel(found.models, model)) ? lost : undefined);
    }

    async #ask(server: StoredServer): Promise<ServerProbe | undefined> {
        const { id } = server;
        const revision = this.#revisions.get(id);
        const question = `${id} ${String(revision)}`;
        const running = this.#running.get(question);

        if (running) {
            return await running;
        }

        const ask = async (): Promise<ServerProbe | undefined> => {
            const endpoint = this.endpointOf(id);

            if (endpoint === undefined) {
                return undefined;
            }

            const probe = await (this.#options.probe ?? probeServer)(endpoint, this.#options.now);

            // Moved, removed or switched off while the answer was on its way: it is not about this server any more.
            if (this.#revisions.get(id) !== revision) {
                return undefined;
            }

            this.#probes.set(id, probe);
            this.#keepModels(id, probe);
            this.#options.onChange();

            return probe;
        };
        const answer = ask();

        this.#running.set(question, answer);

        try {
            return await answer;
        } finally {
            this.#running.delete(question);
        }
    }

    #outdate(id: string): void {
        this.#probes.delete(id);
        this.#revisions.set(id, (this.#revisions.get(id) ?? 0) + 1);
    }

    #keepModels(id: string, { models, state }: ServerProbe): void {
        const served = models.slice(0, MAX_KEPT_MODELS).map((model) => model.id);
        const kept = this.#registry.servers.find((server) => server.id === id)?.models;

        if (state === "ready" && JSON.stringify(kept) !== JSON.stringify(served)) {
            this.#replace(id, (server) => {
                return { ...server, models: served };
            });
        }
    }

    #isFresh(probe: ServerProbe | undefined): boolean {
        return probe !== undefined && (this.#options.now ?? Date.now)() - probe.checkedAt < FRESH_MS;
    }

    #networks(): Network[] {
        return networksOf(this.#options.interfaces());
    }

    #seal(key: string): string {
        if (!this.#options.vault.isAvailable()) {
            throw new Error("this system has no secret storage, so a key cannot be kept");
        }

        return this.#options.vault.encrypt(key);
    }

    /** Throws when the server is gone, its new address is another one's, or its fallback is no other server. */
    #checkChange(id: string, baseUrl: string | undefined, fallbackId: string | null | undefined): void {
        const others = this.#registry.servers.filter((server) => server.id !== id);

        this.#require(id);

        if (others.some((other) => other.baseUrl === baseUrl)) {
            throw new Error("that server is already in the list");
        }

        if (typeof fallbackId === "string" && others.every((other) => other.id !== fallbackId)) {
            throw new Error("the fallback must be another server in the list");
        }
    }

    #requireEnabled(): void {
        if (!this.isEnabled) {
            throw new Error("turn inference servers on first");
        }
    }

    #require(id: string): StoredServer {
        const server = this.#registry.servers.find((entry) => entry.id === id);

        if (server === undefined) {
            throw new Error("that server is not in the list any more");
        }

        return server;
    }

    #replace(id: string, change: (server: StoredServer) => StoredServer): void {
        this.#save({ ...this.#registry, servers: this.#registry.servers.map((server) => (server.id === id ? change(server) : server)) });
    }

    #save(registry: StoredRegistry): void {
        writeRegistry(this.#options.file, registry);
        this.#registry = registry;
        this.#options.onChange();
    }
}
