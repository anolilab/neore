/** What sent a prompt that nobody typed to a chat on a computer (`originTextPart` in the backend's `chat/lib/attached-text.ts`). */
export type PromptOrigin =
    | {
          kind: "api_key";
          /** The key's name. */
          name: string;
      }
    | {
          /** A run nobody was there for. */
          kind: "unattended";
          /** What started it: the name of a task. */
          name: string;
      }
    /** Something this app does not know: an installed app can be older than what a message names. */
    | { kind: "other" };

const readOrigin = ({ kind, name }: { kind?: unknown; name?: unknown }): PromptOrigin => {
    if ((kind === "api_key" || kind === "unattended") && typeof name === "string") {
        return { kind, name };
    }

    return { kind: "other" };
};

export const promptOriginOf = (parts: ReadonlyArray<unknown>): PromptOrigin | undefined => {
    const origin = parts
        .map((part) => (part as { providerMetadata?: { neore?: { origin?: unknown } } } | null)?.providerMetadata?.neore?.origin)
        .find((found) => typeof found === "object" && found !== null);

    return origin && readOrigin(origin);
};
