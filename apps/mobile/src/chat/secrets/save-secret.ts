import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import { asTypedSecret, SECRET_HEADER_WEAK, SECRET_SERVER_MOVED } from "@neore/backend/request-secret-limits";
import type { SecretDestination } from "@neore/backend/secret-destination";
import { MCP_DESTINATION, uniquelyNamed } from "@neore/backend/secret-destination";

import { isDefiniteRefusal } from "@/notifications/host-permission-answer";

import type { SaveFailure } from "./review-rows";

export type SecretClient = Pick<LunoraClient, "mutation" | "query">;

export interface SecretServer {
    name: string;
    url: string;
}

/** The person's saved MCP servers a header can go to. */
export const readSecretServers = async (client: SecretClient): Promise<SecretServer[]> => {
    const preferences = await client.query(api.auth.functions.getAIUserPreferences, {});

    return uniquelyNamed(
        (preferences?.mcpServers ?? []).map(({ name, url }) => {
            return { name, url };
        }),
    );
};

/** Saves one secret where the agent uses it. Never rejects, and keeps no copy of the value: `undefined` once it is saved, else why not. */
export const saveSecret = async (
    client: SecretClient,
    { destination, servers, value }: { destination: SecretDestination; servers: ReadonlyArray<SecretServer>; value: string },
): Promise<SaveFailure | undefined> => {
    const { header, kind, server } = destination;
    const isHeader = kind === MCP_DESTINATION;

    try {
        // `onlineOnly`: a secret is never held for a later connection.
        await client.mutation(
            api.chat.composer_secret.saveComposerSecret,
            {
                ...isHeader && { expectedUrl: servers.find((candidate) => candidate.name === server)?.url },
                use: isHeader ? { header: header.trim(), kind: "mcp_header", server } : { kind: "provider_key", provider: kind },
                value: asTypedSecret(value),
            },
            { onlineOnly: true },
        );

        return undefined;
    } catch (error) {
        const code = (error as { data?: { code?: unknown } } | null)?.data?.code;

        if (code === SECRET_SERVER_MOVED) {
            return "moved";
        }

        if (code === SECRET_HEADER_WEAK) {
            return "weak";
        }

        // Saving the same value there again is harmless, so a lost answer only has to be said.
        return isDefiniteRefusal(error) ? "failed" : "unconfirmed";
    }
};
