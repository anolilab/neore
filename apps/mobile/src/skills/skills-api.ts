import type { LunoraClient, Unsubscribe } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

import { isNetworkFailure } from "../offline/connectivity";
import { settleQuietly } from "../offline/quietly";
import { writeErrorMessage } from "../projects/projects-api";

export interface SkillRow {
    description: string;
    id: string;
    /** Whether the skill is switched on for this account. A skill with no switch state reads as off, as on the web. */
    isEnabled: boolean;
    name: string;
    slug: string;
}

/** The slice of the client this uses, so tests can fake it. */
export type SkillsClient = Pick<LunoraClient, "action" | "mutation" | "subscribe">;

/** An unsubscribe that also reads the list again, for a change no live frame announces. */
export type SkillsWatch = Unsubscribe & { refresh: () => void };

/**
 * Live: every skill this account can switch, on or off. The list is an action (it joins the account's own, shared and
 * installed skills), so it is read again whenever the enabled-skills query changes, which is what any switch from the web
 * app or the CLI moves. A skill created, renamed or deleted while off moves no frame: `refresh` (called on reconnect and
 * after a switch) covers those. One read runs at a time with one more queued, so a burst of frames costs two reads at
 * most, and an answer that arrives after `stop` is dropped. A lost connection keeps the rows on screen and says nothing:
 * the next frame or refresh reads again.
 */
export const watchSkills = (client: SkillsClient, onRows: (rows: SkillRow[]) => void, onError: (message: string) => void): SkillsWatch => {
    let isStopped = false;
    let isReading = false;
    let isQueued = false;

    const read = async (): Promise<void> => {
        if (isReading) {
            isQueued = true;

            return;
        }

        isReading = true;

        try {
            const skills = await client.action(api.skills.functions.getSkills, {});

            if (!isStopped) {
                onRows(
                    skills.map((skill) => {
                        // The list query carries `enabled` at runtime but does not declare it: only `true` is on.
                        const isEnabled = "enabled" in skill && skill.enabled === true;

                        // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
                        return { description: skill.description, id: skill._id, isEnabled, name: skill.name, slug: skill.slug };
                    }),
                );
            }
        } catch (error) {
            if (!isStopped && !isNetworkFailure(error)) {
                onError(error instanceof Error ? error.message : "Skills could not be loaded.");
            }
        } finally {
            isReading = false;
        }

        if (isQueued && !isStopped) {
            isQueued = false;
            await read();
        }
    };
    const stopSubscription = client.subscribe(
        api.skills.functions.getEnabledSkillsMetadata,
        {},
        () => {
            settleQuietly(read);
        },
        {
            onError: (error) => {
                if (!isStopped) {
                    onError(error.message);
                }
            },
        },
    );

    return Object.assign(
        () => {
            isStopped = true;
            stopSubscription();
        },
        {
            refresh: () => {
                settleQuietly(read);
            },
        },
    );
};

/**
 * Switches one skill on or off for this account. `onlineOnly`: a write made while the connection is down is refused,
 * never queued for a later replay. Resolves to what to tell the person when the server or the connection refused it,
 * and to `undefined` when it went through.
 */
export const setSkillEnabled = async (client: Pick<LunoraClient, "mutation">, skillId: string, isEnabled: boolean): Promise<string | undefined> => {
    try {
        await client.mutation(api.skills.functions.setSkillEnabled, { enabled: isEnabled, skillId: skillId as Id<"skills"> }, { onlineOnly: true });
    } catch (error) {
        return writeErrorMessage(error);
    }

    return undefined;
};

/** The rows with each pending switch applied, so a flipped switch holds its new position until the server's list agrees. */
export const applyPending = (rows: SkillRow[], pending: Readonly<Record<string, boolean>>): SkillRow[] =>
    rows.map((row) => {
        const flipped = pending[row.id];

        return flipped === undefined ? row : { ...row, isEnabled: flipped };
    });

/** Drops each pending switch the server's rows now agree with, or whose skill is gone. Returns `pending` itself when nothing changes. */
export const settlePending = (rows: SkillRow[], pending: Readonly<Record<string, boolean>>): Readonly<Record<string, boolean>> => {
    const byId = new Map(rows.map((row) => [row.id, row.isEnabled]));
    const remaining = Object.entries(pending).filter(([id, isOn]) => byId.has(id) && byId.get(id) !== isOn);

    return remaining.length === Object.keys(pending).length ? pending : Object.fromEntries(remaining);
};
