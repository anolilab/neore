import { internal } from "../_generated/internal";
import { callOnShard } from "../lib/cross-shard";
import { logger } from "../lib/logger";
import type { EmailLocale } from "./locale";
import { emailLocaleOf } from "./locale";

const emailLogger = logger.scope("email");

/** The language a person uses the app in, or `null`. A read that fails is `null` too: a mail in another language is better than none. */
export const storedLanguageOf = async (userId: string): Promise<EmailLocale | null> => {
    try {
        return emailLocaleOf(await callOnShard(internal.email.language.appLanguageOf, { userId }, { shardKey: userId })) ?? null;
    } catch (error) {
        emailLogger.warn("The stored language of a person could not be read", { error });

        return null;
    }
};
