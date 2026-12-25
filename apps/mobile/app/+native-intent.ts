import { isShareLink } from "@/share-in/share-link";

/**
 * Every link that opens the app passes here before the router reads it. A share arrives as a link that names no screen
 * (`share-link.ts`): a launch opens on the chat list, a running app stays where it is, and `useShareIn` opens the new chat.
 */
export const redirectSystemPath = ({ initial, path }: { initial: boolean; path: string }): string | null => {
    if (!isShareLink(path)) {
        return path;
    }

    // eslint-disable-next-line unicorn/no-null -- expo-router's contract: `null` stays on the current screen
    return initial ? "/" : null;
};
