"use client";

/**
 * ThreadWelcome v2 - Welcome message for empty threads
 *
 * No assistant-ui dependencies - uses useChatIsEmpty from ChatContext.
 */

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useHidesPersonalInfo } from "@/features/hiding/lib/use-hides-personal-info";

const ThreadWelcome: FC = () => {
    const { t } = useLingui();
    const { data: sessionData } = useAuthSession();
    const hidesPersonalInfo = useHidesPersonalInfo();

    const getWelcomeMessage = () => {
        // No name while personal information is hidden
        if (hidesPersonalInfo) {
            return t`What are we making today?`;
        }

        if (sessionData?.user?.name) {
            const firstName = sessionData.user.name.trim().split(" ", 1)[0] ?? "";

            return t`What are we making today, ${firstName}?`;
        }

        return t`What are we making today?`;
    };

    return (
        <div className="flex w-full max-w-[var(--thread-max-width)] grow flex-col dark:text-white">
            <div className="flex w-full grow flex-col items-center justify-center">
                <p className="m-0 text-center text-2xl font-medium tracking-tight text-balance sm:text-[1.75rem]">{getWelcomeMessage()}</p>
            </div>
        </div>
    );
};

export default ThreadWelcome;
