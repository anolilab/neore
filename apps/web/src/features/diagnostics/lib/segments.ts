import type { Share } from "@neore/client-runtime/device-usage";

/** The colour of a chat, the same in the bar and in its row: by its place among the chats. */
export const chatColor = (index: number): string => `var(--chart-${String((index % 4) + 1)})`;

export const LEFT_COLOR = "var(--chart-5)";
export const APP_COLOR = "var(--foreground)";
/** Lighter than Neore's own: what is not ours steps back. */
export const OTHERS_COLOR = "color-mix(in oklab, var(--muted-foreground) 45%, var(--background))";

export interface Segment {
    color: string;
    key: string;
    memoryKb: number;
}

interface Used extends Share {
    app: Share;
    sessions: ReadonlyArray<Share & { id: string; isLeft: boolean }>;
}

/** The memory of the computer in parts: chats, leftovers, Neore itself, other apps and what is free. */
export const memorySegments = (
    { app, memoryKb, sessions }: Used,
    totalMemoryKb: number,
): { free: number; neore: number; others: number; segments: Segment[] } => {
    const chats = sessions.filter(({ isLeft }) => !isLeft).toSorted((left, right) => right.memoryKb - left.memoryKb);
    const left = sessions.filter(({ isLeft }) => isLeft).reduce((sum, session) => sum + session.memoryKb, 0);
    const neore = [app, ...sessions].reduce((sum, share) => sum + share.memoryKb, 0);
    // The two are measured in different ways, so ours can come out above what the computer says is in use.
    const others = Math.max(0, memoryKb - neore);
    const free = Math.max(0, totalMemoryKb - memoryKb);

    return {
        free,
        neore,
        others,
        segments: [
            ...chats.map((chat, index) => {
                return { color: chatColor(index), key: chat.id, memoryKb: chat.memoryKb };
            }),
            { color: LEFT_COLOR, key: "left", memoryKb: left },
            { color: APP_COLOR, key: "app", memoryKb: app.memoryKb },
            { color: OTHERS_COLOR, key: "others", memoryKb: others },
            { color: "var(--muted)", key: "free", memoryKb: free },
        ].filter((segment) => segment.memoryKb > 0),
    };
};
