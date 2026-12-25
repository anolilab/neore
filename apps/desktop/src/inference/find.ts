/**
 * Looks for inference servers on this computer's own networks, once the person has agreed to the networks named to them. It asks
 * the usual ports of each address for a model list and sends no key: a server that wants one is reported as such.
 */
import type { NetworkInterfaceInfo } from "node:os";

import { isPrivateAddress } from "./address";
import { lanText, UnreachableError } from "./client";

/** Default ports of Ollama, LM Studio, llama.cpp and vLLM. */
export const SERVER_PORTS: ReadonlyArray<number> = [11_434, 1234, 8080, 8000];

/** A wider network is asked only around this computer: 254 addresses is a home or an office floor, and takes seconds. */
const HOSTS_PER_NETWORK = 254;
const CONCURRENCY = 96;
const CONNECT_TIMEOUT_MS = 500;
const ANSWER_TIMEOUT_MS = 2500;

export interface Network {
    /** Shown to the person: `192.168.1.0/24`. */
    label: string;
    /** This computer's own last number there: it is asked as 127.0.0.1 already. */
    own: number;
    prefix: string;
}

export interface FoundServer {
    baseUrl: string;
    models: string[];
    needsKey: boolean;
}

/** This computer's private IPv4 networks, as the /24 each of its addresses is in. */
export const networksOf = (interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): Network[] => {
    const networks = new Map<string, Network>();

    const entries = Object.values(interfaces).flatMap((list) => list ?? []);

    for (const { address, family, internal } of entries) {
        if (family !== "IPv4" || internal || !isPrivateAddress(address)) {
            continue;
        }

        const parts = address.split(".");
        const prefix = parts.slice(0, 3).join(".");

        networks.set(prefix, { label: `${prefix}.0/24`, own: Number(parts[3]), prefix });
    }

    // eslint-disable-next-line unicorn/prefer-iterator-to-array -- the desktop's tsconfig `lib` has no iterator helpers
    return [...networks.values()];
};

const modelIdsOf = (text: string): string[] | undefined => {
    try {
        const list = (JSON.parse(text) as { data?: unknown } | null)?.data;

        return Array.isArray(list) ? (list as { id?: unknown }[]).map(({ id }) => id).filter((id): id is string => typeof id === "string") : undefined;
    } catch {
        return undefined;
    }
};

/** The model server at `host:port`, or `undefined` when nothing, or something else, is there. */
export const askHost = async (host: string, port: number, signal?: AbortSignal): Promise<FoundServer | undefined> => {
    const baseUrl = `http://${host}:${String(port)}/v1`;

    try {
        const { status, text } = await lanText({}, `${baseUrl}/models`, { connectTimeoutMs: CONNECT_TIMEOUT_MS, signal, timeoutMs: ANSWER_TIMEOUT_MS });

        if (status === 401 || status === 403) {
            // Any locked web page answers so: only one that speaks the API's error format is a model server.
            return text.includes('"error"') ? { baseUrl, models: [], needsKey: true } : undefined;
        }

        const models = status === 200 ? modelIdsOf(text) : undefined;

        return models && { baseUrl, models, needsKey: false };
    } catch (error) {
        if (!(error instanceof UnreachableError) && signal?.aborted) {
            throw error;
        }

        return undefined;
    }
};

export interface FindOptions {
    ask?: typeof askHost;
    networks: ReadonlyArray<Network>;
    /** Ports to ask besides the usual ones: the port of a server being looked for. */
    ports?: ReadonlyArray<number>;
    signal?: AbortSignal;
}

/** Every model server on this computer and `networks`. */
export const findServers = async ({ ask = askHost, networks, ports = [], signal }: FindOptions): Promise<FoundServer[]> => {
    const hosts = [
        "127.0.0.1",
        ...networks.flatMap(({ own, prefix }) =>
            Array.from({ length: HOSTS_PER_NETWORK }, (_, index) => index + 1)
                .filter((host) => host !== own)
                .map((host) => `${prefix}.${String(host)}`),
        ),
    ];
    const targets = [...new Set([...ports, ...SERVER_PORTS])].flatMap((port) => hosts.map((host) => [host, port] as const));
    const found: FoundServer[] = [];
    let next = 0;

    const work = async (): Promise<void> => {
        while (next < targets.length && !signal?.aborted) {
            const target = targets[next];

            next += 1;

            // eslint-disable-next-line no-await-in-loop -- each worker asks one address after the other
            const server = target && (await ask(target[0], target[1], signal));

            if (server) {
                found.push(server);
            }
        }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, work));

    return found;
};
