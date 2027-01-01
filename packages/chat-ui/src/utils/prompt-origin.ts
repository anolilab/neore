/** What sent a prompt that nobody typed to a chat on a computer (`originTextPart` in the backend's `chat/lib/attached-text.ts`). */
export type PromptOrigin =
    | {
          kind: "api_key";
          /** The key's name. */
          name: string;
      }
    | {
          /** A run of a task of the person's, which nobody was there for. */
          kind: "task";
          /** The task's name. */
          name: string;
      }
    | {
          /** What came to a webhook of the person's, with text others may have written. */
          kind: "webhook";
          /** The trigger's name. */
          name: string;
      }
    /** Something this app does not know: an installed app can be older than what a message names. */
    | { kind: "other" };

/** What starts the run of a task (`vRunSource` in the backend's `acp/validators.ts`). Whatever else starts one is no task of the person's. */
const TASK_SOURCES: ReadonlySet<unknown> = new Set(["dependency", "manual", "schedule"]);

const readOrigin = ({ kind, name, source }: { kind?: unknown; name?: unknown; source?: unknown }): PromptOrigin => {
    if (typeof name !== "string") {
        return { kind: "other" };
    }

    if (kind === "api_key") {
        return { kind, name };
    }

    if (kind !== "unattended") {
        return { kind: "other" };
    }

    if (source === "webhook") {
        return { kind: source, name };
    }

    return TASK_SOURCES.has(source) ? { kind: "task", name } : { kind: "other" };
};

export const promptOriginOf = (parts: ReadonlyArray<unknown>): PromptOrigin | undefined => {
    const origin = parts
        .map((part) => (part as { providerMetadata?: { neore?: { origin?: unknown } } } | null)?.providerMetadata?.neore?.origin)
        .find((found) => typeof found === "object" && found !== null);

    return origin && readOrigin(origin);
};
