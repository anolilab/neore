import type { LunoraClient, Unsubscribe } from "@lunora/client";
import { api } from "@neore/backend/api";

export interface SkillRow {
    description: string;
    name: string;
    slug: string;
}

/** The slice of the client this uses, so tests can fake it. */
export type SkillsClient = Pick<LunoraClient, "subscribe">;

/**
 * Live: the enabled skills the chat pipeline shows the model, as the server computes them. Read-only on the phone: a skill
 * is switched on, edited and run from the web app or the CLI, and this list follows those changes from any client.
 */
export const watchEnabledSkills = (client: SkillsClient, onRows: (rows: SkillRow[]) => void, onError: (message: string) => void): Unsubscribe =>
    client.subscribe(
        api.skills.functions.getEnabledSkillsMetadata,
        {},
        (skills) => {
            onRows(
                skills.map((skill) => {
                    return { description: skill.description, name: skill.name, slug: skill.slug };
                }),
            );
        },
        { onError: (error) => onError(error.message) },
    );
