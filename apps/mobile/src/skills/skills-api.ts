import type { LunoraClient, Unsubscribe } from "@lunora/client";
import { getErrorCode } from "@lunora/client";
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

/** An unsubscribe that also reads the list again, for a change no live frame announces. `refresh` says whether the read answered. */
export type SkillsWatch = Unsubscribe & { refresh: () => Promise<boolean> };

/**
 * Live: every skill this account can switch, on or off. The list is an action (it joins the account's own, shared and
 * installed skills), so it is read again whenever the enabled-skills query changes, which is what any switch from the web
 * app or the CLI moves. A skill created, renamed or deleted while off moves no frame: `refresh` (called on reconnect and
 * after a switch) covers those. One read runs at a time with one more queued behind it, shared by every caller that
 * arrives meanwhile, so a burst of frames costs two reads at most, and an answer that arrives after `stop` is dropped.
 * A read that fails on the network keeps the rows on screen and is reported through `onRead("failed")`, so a dead server
 * shows as offline here too; a refusal goes to `onError`.
 */
export const watchSkills = (
    client: SkillsClient,
    onRows: (rows: SkillRow[]) => void,
    onError: (message: string) => void,
    onRead: (outcome: "failed" | "succeeded") => void,
): SkillsWatch => {
    let isStopped = false;
    let running: Promise<boolean> | undefined;
    let trailing: Promise<boolean> | undefined;

    const readOnce = async (): Promise<boolean> => {
        try {
            // `fresh`: this read follows a change, so it must not get the list the server cached before it.
            const skills = await client.action(api.skills.functions.getSkills, { fresh: true });

            if (isStopped) {
                return false;
            }

            onRows(
                skills.map((skill) => {
                    // The list query carries `enabled` at runtime but does not declare it: only `true` is on.
                    const isEnabled = "enabled" in skill && skill.enabled === true;

                    // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
                    return { description: skill.description, id: skill._id, isEnabled, name: skill.name, slug: skill.slug };
                }),
            );
            onRead("succeeded");

            return true;
        } catch (error) {
            if (isStopped) {
                return false;
            }

            if (isNetworkFailure(error)) {
                onRead("failed");
            } else {
                // A refusal the server sent (it carries a code) is an answer: the server was reached, so the connection
                // check ends. Without this a refused reconnect read leaves `recovering` set and every switch disabled
                // with no retry running. A local failure carries no code and proves nothing about the connection.
                if (getErrorCode(error) !== undefined) {
                    onRead("succeeded");
                }

                onError(error instanceof Error ? error.message : "Skills could not be loaded.");
            }

            return false;
        }
    };

    const read = async (): Promise<boolean> => {
        if (isStopped) {
            return false;
        }

        if (running === undefined) {
            running = readOnce();

            const answered = await running;

            running = undefined;

            return answered;
        }

        // Behind the read in flight: one more read, shared by every caller that arrives meanwhile.
        const waitFor = running;

        trailing ??= (async () => {
            await waitFor;
            trailing = undefined;

            return await read();
        })();

        return await trailing;
    };
    const stopSubscription = client.subscribe(
        api.skills.functions.getEnabledSkillsMetadata,
        {},
        // The client passes no value while it reloads its queries for a new sign-in: the rows stand until the next answer.
        (skills: unknown[] | undefined) => {
            if (skills !== undefined) {
                settleQuietly(read);
            }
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
        { refresh: read },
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
