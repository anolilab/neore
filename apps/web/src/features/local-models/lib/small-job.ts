/**
 * One short text from a local model, in one answer: a chat's title, a commit message. Not a chat turn, so nothing streams and
 * nothing is saved here.
 *
 * It is asked again in two cases only, once each, and both are certain to be worth it: the answer had no text, or the server
 * refused one optional field by its name. A server that cannot be reached, a stopped job and every other refusal end it.
 */
import { LocalHttpError } from "./local-errors";

/** Fields a server may not know. What it names is left out and the request sent once more; the prompt never changes. */
const OPTIONAL_FIELDS = ["max_tokens", "reasoning_effort", "temperature"] as const;

type OptionalField = (typeof OPTIONAL_FIELDS)[number];

/** How a refusal names a field. Ollama answers `reasoning_effort` for a model that has none with `"<model>" does not support thinking`. */
const NAMES: Record<OptionalField, ReadonlyArray<string>> = {
    max_tokens: ["max_tokens"],
    reasoning_effort: ["reasoning_effort", "does not support thinking"],
    temperature: ["temperature"],
};

export interface SmallJob {
    baseUrl: string;
    fetchImpl?: typeof fetch;
    maxTokens: number;
    model: string;
    prompt: string;
    signal?: AbortSignal;
    system: string;
    timeoutMs?: number;
}

/** A small model that thinks first may take a while; one that is still loading, longer. */
export const SMALL_JOB_TIMEOUT_MS = 90_000;
/** On a server on the network the job waits for the chats first, for as long as the app lets a request wait. */
export const QUEUED_JOB_TIMEOUT_MS = 10 * 60_000 + SMALL_JOB_TIMEOUT_MS;

const THINKING = /<think>[\s\S]*?(?:<\/think>|$)/giu;

/** The answer without the thinking some models write into it. */
const textOf = (body: unknown): string => {
    const content = (body as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content;

    return typeof content === "string" ? content.replaceAll(THINKING, "").trim() : "";
};

const messageOf = (text: string): string | undefined => {
    try {
        const { error } = JSON.parse(text) as { error?: string | { message?: unknown } };
        const message = typeof error === "string" ? error : error?.message;

        return typeof message === "string" ? message.slice(0, 300) : undefined;
    } catch {
        return text.trim().slice(0, 300) || undefined;
    }
};

/** The one optional field a refusal names; `undefined` when it names none, or more than one, since then it is not clear what to leave out. */
const refusedField = (error: unknown, sent: ReadonlySet<OptionalField>): OptionalField | undefined => {
    if (!(error instanceof LocalHttpError) || (error.status !== 400 && error.status !== 422)) {
        return undefined;
    }

    const named = OPTIONAL_FIELDS.filter((field) => sent.has(field) && NAMES[field].some((name) => error.message.includes(name)));

    return named.length === 1 ? named[0] : undefined;
};

/** The model's text, or `undefined` when it gave none twice. Rejects as `streamLocalChat` does. */
export const askSmallJob = async ({
    baseUrl,
    fetchImpl = fetch,
    maxTokens,
    model,
    prompt,
    signal,
    system,
    timeoutMs = SMALL_JOB_TIMEOUT_MS,
}: SmallJob): Promise<string | undefined> => {
    const fields = new Set<OptionalField>(OPTIONAL_FIELDS);
    const values = { max_tokens: maxTokens, reasoning_effort: "low", temperature: 0.2 };
    const deadline = AbortSignal.timeout(timeoutMs);

    const ask = async (): Promise<string> => {
        const optional = Object.fromEntries([...fields].map((field) => [field, values[field]]));
        const response = await fetchImpl(`${baseUrl}/chat/completions`, {
            body: JSON.stringify({
                messages: [
                    { content: system, role: "system" },
                    { content: prompt, role: "user" },
                ],
                model,
                stream: false,
                ...optional,
            }),
            headers: { accept: "application/json", "content-type": "application/json" },
            method: "POST",
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });

        if (!response.ok) {
            throw new LocalHttpError(response.status, messageOf(await response.text()));
        }

        return textOf(await response.json());
    };

    const askWithoutRefused = async (): Promise<string> => {
        try {
            return await ask();
        } catch (error) {
            const field = refusedField(error, fields);

            if (field === undefined) {
                throw error;
            }

            fields.delete(field);

            return await ask();
        }
    };

    return (await askWithoutRefused()) || (await ask()) || undefined;
};
