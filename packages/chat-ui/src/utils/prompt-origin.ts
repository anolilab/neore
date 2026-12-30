/** What sent a prompt that nobody typed to a chat on a computer (`originTextPart` in the backend's `chat/lib/attached-text.ts`). */
export interface PromptOrigin {
    kind: "api_key";
    /** What it goes by: an API key's name. */
    name: string;
}

export const promptOriginOf = (parts: ReadonlyArray<unknown>): PromptOrigin | undefined =>
    parts
        .map((part) => (part as { providerMetadata?: { neore?: { origin?: Partial<PromptOrigin> } } } | null)?.providerMetadata?.neore?.origin)
        .find((origin): origin is PromptOrigin => typeof origin?.kind === "string" && typeof origin.name === "string");
