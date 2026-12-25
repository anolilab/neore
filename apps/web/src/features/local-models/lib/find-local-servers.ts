/**
 * Looks for a model server on this computer at the ports the common ones listen on. Runs in the browser and only on loopback, when
 * the person asks for it; no key is ever sent.
 */
import { listLocalModels } from "./local-client";
import type { LocalErrorInfo } from "./local-errors";
import { diagnoseLocalError } from "./local-errors";
import { offeredNetworkServers } from "./network-servers";

interface Candidate {
    /** The port is this server's own by convention, so whatever refuses this site there is worth naming. Others are common development ports. */
    isDedicated: boolean;
    name: string;
    port: number;
}

/** Default ports, from each project's documentation. */
export const LOCAL_SERVER_CANDIDATES: ReadonlyArray<Candidate> = [
    { isDedicated: true, name: "Ollama", port: 11_434 },
    { isDedicated: true, name: "LM Studio", port: 1234 },
    { isDedicated: false, name: "llama.cpp", port: 8080 },
    { isDedicated: false, name: "vLLM", port: 8000 },
    { isDedicated: false, name: "Jan", port: 1337 },
];

export interface FoundServer {
    baseUrl: string;
    /** Chat models, in the server's order; embedding models are left out. */
    models: string[];
    name: string;
}

/** A server that is there and refuses this site, with the reason. */
export interface BlockedServer {
    baseUrl: string;
    info: LocalErrorInfo;
    name: string;
}

export interface FindResult {
    blocked: BlockedServer[];
    found: FoundServer[];
    /** Why nothing could be asked at all (the browser refuses loopback); the other lists are empty then. */
    problem?: LocalErrorInfo;
}

/** Names of models that answer no chat. */
export const EMBEDDING_MODEL = /embed|\bbge\b|rerank/iu;

type Answer = { info: LocalErrorInfo } | { models: string[] };

const ask = async (baseUrl: string, fetchImpl: typeof fetch, diagnose: typeof diagnoseLocalError): Promise<Answer> => {
    try {
        return { models: await listLocalModels(baseUrl, fetchImpl) };
    } catch (error) {
        return { info: await diagnose(error, baseUrl) };
    }
};

export const findLocalServers = async (
    fetchImpl: typeof fetch = fetch,
    /** Injectable because the real one probes the network. */
    diagnose: typeof diagnoseLocalError = diagnoseLocalError,
): Promise<FindResult> => {
    const offered = offeredNetworkServers();
    const answers = await Promise.all(
        LOCAL_SERVER_CANDIDATES.map(async (candidate) => {
            const baseUrl = `http://localhost:${candidate.port}/v1`;

            return { ...candidate, answer: await ask(baseUrl, fetchImpl, diagnose), baseUrl };
        }),
    );
    const result: FindResult = { blocked: [], found: [] };

    for (const { answer, baseUrl, isDedicated, name } of answers) {
        if ("models" in answer) {
            result.found.push({ baseUrl, models: answer.models.filter((model) => !EMBEDDING_MODEL.test(model)), name });
        } else if (answer.info.kind === "permission-denied" || answer.info.kind === "mixed-content") {
            // The browser's own refusal, the same for every port.
            return { blocked: [], found: [], problem: answer.info };
        } else if (isDedicated && answer.info.kind === "cors") {
            result.blocked.push({ baseUrl, info: answer.info, name });
        }
    }

    // The network's come first: the person registered them by name.
    result.found.unshift(...(await offered));

    return result;
};
