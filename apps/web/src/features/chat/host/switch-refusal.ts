import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

const KEY_CODEX = msg`This chat may hold a message an API key sent, so it cannot go to Codex, which reads files on the computer without asking. Use another agent, or start a new chat with Codex.`;

/** A refused switch of agent in the person's language, where the app has words for its code; else undefined, and the backend's own sentence is shown. */
export const switchRefusalText = (error: unknown, i18n: Pick<I18n, "_">): string | undefined =>
    (error as { data?: { code?: unknown } } | null)?.data?.code === "AGENT_SWITCH_KEY_CODEX" ? i18n._(KEY_CODEX) : undefined;
