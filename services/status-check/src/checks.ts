import type { PartId, Reading } from "./rules";

export interface StatusEnv {
    BACKEND_URL: string;
    BROWSER_RENDERER: Fetcher;
    DB: D1Database;
    DOCUMENT_PARSER: Fetcher;
    GATEWAY_URL: string;
    KNOWLEDGE_INDEX: Vectorize;
    SITE_URL: string;
}

/** What a test replaces. */
export interface Io {
    fetch: (url: string, init: RequestInit) => Promise<Response>;
    wait: (ms: number) => Promise<void>;
}

/** `silent`: no answer came at all. Without a value the answer says nothing about the part. */
type Answer = Reading | "silent" | undefined;

/** The zone's bot protection can let the checks through by it. */
export const USER_AGENT = "neore-status-check";

const TIMEOUT_MS = 10_000;
const SLOW_MS = 5000;
const RETRY_MS = 2000;
/** Below this many models in use, the share says nothing: one person's own bad key opens a model's breaker too. */
const FEWEST_MODELS = 4;
/** Not ours and not on our network: tells "Neore does not answer" from "this checker reaches nothing". */
const OUTSIDE_URL = "https://github.com/robots.txt";
/** As wide as the index (`bge-m3`). */
const ANY_VECTOR = Array.from({ length: 1024 }, (_, index) => index + 1);

/** The gateway's two numbers. A gateway that does not send them still answered. */
const judgeModels = (body: unknown): Reading => {
    const { open, total } = (body as { models?: { open?: number; total?: number } }).models ?? {};

    if (open === undefined || total === undefined || total < FEWEST_MODELS) {
        return "works";
    }

    if (open >= total) {
        return "down";
    }

    return open * 4 >= total ? "slow" : "works";
};

const timed = async (call: (signal: AbortSignal) => Promise<Answer>): Promise<Answer> => {
    const started = Date.now();

    try {
        const answer = await call(AbortSignal.timeout(TIMEOUT_MS));

        return answer === "works" && Date.now() - started > SLOW_MS ? "slow" : answer;
    } catch {
        return "silent";
    }
};

const ask = async (
    send: Io["fetch"],
    url: string,
    { accept = [200], judge, ...init }: RequestInit & { accept?: number[]; judge?: (body: unknown) => Reading } = {},
): Promise<Answer> =>
    await timed(async (signal) => {
        const response = await send(url, {
            cache: "no-store",
            redirect: "manual",
            ...init,
            headers: { "cache-control": "no-cache", "user-agent": USER_AGENT, ...(init.headers as Record<string, string> | undefined) },
            signal,
        });

        if (judge && accept.includes(response.status)) {
            return judge(await response.json());
        }

        await response.body?.cancel();

        // Our own rate limit answered, not the part.
        if (response.status === 429) {
            return undefined;
        }

        return accept.includes(response.status) ? "works" : "down";
    });

/** One reading per part. A part without one could not be checked, which is never "down". */
export const readParts = async (env: StatusEnv, { fetch: send, wait }: Io, now: number): Promise<Record<PartId, Reading | undefined>> => {
    const twice = async (check: () => Promise<Answer>): Promise<Answer> => {
        const first = await check();

        if (first !== "down" && first !== "silent") {
            return first;
        }

        await wait(RETRY_MS);

        return await check();
    };

    const [site, chats, models, documents, browsing, knowledge] = await Promise.all([
        // The number makes the address new each minute, so no cache can answer for a dead site.
        twice(async () => await ask(send, `${env.SITE_URL}/?status-check=${String(now)}`, { accept: [200, 302] })),
        // Reads a global table, as the deploy's smoke test does: `/api/health` answers without the database.
        twice(
            async () =>
                await ask(send, `${env.BACKEND_URL}/_lunora/rpc`, {
                    body: JSON.stringify({ args: {}, functionPath: "changelog_functions:getChangelogs" }),
                    headers: { "content-type": "application/json" },
                    method: "POST",
                }),
        ),
        twice(async () => await ask(send, `${env.GATEWAY_URL}/health`, { judge: judgeModels })),
        twice(async () => await ask(async (url, init) => await env.DOCUMENT_PARSER.fetch(url, init), "https://document-parser/health")),
        twice(async () => await ask(async (url, init) => await env.BROWSER_RENDERER.fetch(url, init), "https://browser-renderer/health")),
        // A real search, in a namespace nobody writes to: it can never match a person's vector.
        twice(
            async () =>
                await timed(async (signal) => {
                    const search = env.KNOWLEDGE_INDEX.query(ANY_VECTOR, { namespace: USER_AGENT, topK: 1 });

                    await Promise.race([
                        search,
                        new Promise((_resolve, reject) => {
                            signal.addEventListener("abort", () => reject(new Error("timeout")));
                        }),
                    ]);

                    return "works";
                }),
        ),
    ]);

    const isCutOff = [site, chats, models].every((answer) => answer === "silent") && (await ask(send, OUTSIDE_URL)) === "silent";
    const overNetwork = (answer: Answer): Reading | undefined => {
        if (answer === "silent") {
            return isCutOff ? undefined : "down";
        }

        return answer;
    };
    const overBinding = (answer: Answer): Reading | undefined => (answer === "silent" ? "down" : answer);

    return {
        browsing: overBinding(browsing),
        chats: overNetwork(chats),
        documents: overBinding(documents),
        // Without its index the search still answers, by keywords only: worse, not down.
        knowledge: knowledge === "silent" ? "slow" : (knowledge as Reading),
        models: overNetwork(models),
        site: overNetwork(site),
    };
};
