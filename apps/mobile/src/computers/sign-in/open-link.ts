import { safeSignInLink } from "@neore/client-runtime";
import { Linking } from "react-native";

import { withCatch } from "@/lib/guarded";

/**
 * Opens the sign-in page in the system browser. The address is checked again here, at the press: only a plain `https` link goes out, and the
 * app's own browser (which could hold a session) is never used.
 */
export const openSignInLink = async (raw: string): Promise<"failed" | "opened"> => {
    const link = safeSignInLink(raw);

    if (link === undefined) {
        return "failed";
    }

    return await withCatch(
        async () => {
            await Linking.openURL(link.href);

            return "opened" as const;
        },
        () => "failed" as const,
    );
};
