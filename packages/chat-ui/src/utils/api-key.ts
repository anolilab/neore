/** The name of the API key that sent a prompt to a chat on a computer (`apiKeyTextPart` in the backend's `chat/lib/attached-text.ts`): nobody typed it. */
export const apiKeyOf = (parts: ReadonlyArray<unknown>): string | undefined =>
    parts
        .map((part) => (part as { providerMetadata?: { neore?: { apiKey?: unknown } } } | null)?.providerMetadata?.neore?.apiKey)
        .find((name): name is string => typeof name === "string");
