import type { LunoraClient } from "@lunora/client";
import { isRateLimitedError } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { PROJECT_TOOL_CHOICE_FULL } from "@neore/backend/projects/tool-choice-rules";

import type { CatalogInput, ServerOption } from "./catalog";
import { serverOptionsOf } from "./catalog";
import type { ToolChoiceText } from "./text";
import { toolChoiceText } from "./text";

/** The slice of the client this uses, so tests can fake it. */
export type ToolChoiceClient = Pick<LunoraClient, "action" | "mutation" | "query">;

/** What the screen reads: the person's saved choice (`undefined` = none made, everything) and what it could name. */
export interface ChoiceRead {
    options: ServerOption[];
    saved: string[] | undefined;
}

/** One of a person's choices for a project: its servers and apps (`TOOL_CHOICE`) or its skills (`skill-choice.ts`). A constant: the hook reads again when it changes. */
export interface ChoiceSource {
    read: (client: ToolChoiceClient, projectId: string, userId: string) => Promise<ChoiceRead>;
    save: (client: ToolChoiceClient, projectId: string, keys: string[] | undefined) => Promise<void>;
    text: () => ToolChoiceText;
}

/**
 * Reads the choice and both server lists, each from the server. One failing read fails the whole read: the screen then says so and
 * offers a retry, and never shows "every server" in place of a choice it could not read. Nothing is saved on the phone: a key holds a
 * server's address.
 */
export const readToolChoice = async (client: ToolChoiceClient, projectId: string): Promise<ChoiceRead> => {
    const [saved, preferences, connectors] = await Promise.all([
        client.query(api.projects.tool_choice.getProjectToolChoice, { projectId: projectId as Id<"projects"> }),
        client.query(api.auth.functions.getAIUserPreferences, {}),
        client.query(api.connectors.user_connectors.listConnectorCatalog, {}),
    ]);

    const catalog: CatalogInput = {
        connectors: connectors.map((connector) => {
            return {
                connection: connector.connection === null ? undefined : { hasRefreshToken: connector.connection.hasRefreshToken, status: connector.connection.status },
                name: connector.name,
                slug: connector.slug,
            };
        }),
        mcpServers: (preferences?.mcpServers ?? []).map((server) => {
            return { name: server.name, url: server.url };
        }),
    };

    return { options: serverOptionsOf(catalog), saved: saved ?? undefined };
};

/**
 * Saves the person's own choice (`undefined` = every server again, which the server stores as `null`). `onlineOnly`: a write made while the connection is down is refused,
 * never queued for a later replay. The keys are sensitive on the server too; nothing here logs them.
 */
export const saveToolChoice = async (client: ToolChoiceClient, projectId: string, serverKeys: string[] | undefined): Promise<void> => {
    // eslint-disable-next-line unicorn/no-null -- the procedure's own value for "no choice"
    await client.mutation(api.projects.tool_choice.setProjectToolChoice, { projectId: projectId as Id<"projects">, serverKeys: serverKeys ?? null }, { onlineOnly: true });
};

export const TOOL_CHOICE: ChoiceSource = { read: readToolChoice, save: saveToolChoice, text: toolChoiceText };

export type SaveFailure = "full" | "rate_limited" | "other";

/** What kind of refusal a failed save was; the words are the screen's own, never the server's message. */
export const saveFailureOf = (error: unknown): SaveFailure => {
    if (isRateLimitedError(error)) {
        return "rate_limited";
    }

    const code = (error as { data?: { code?: unknown } } | null)?.data?.code;

    return code === PROJECT_TOOL_CHOICE_FULL ? "full" : "other";
};
