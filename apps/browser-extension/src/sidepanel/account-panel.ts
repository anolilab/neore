import type { View } from "@/features/types";

/** What the panel shows, and the account it was opened under. */
export interface AccountPanel {
    activeOrgId: string | null;
    /** Pages whose offer the person removed, by address: it stays removed for that page, in any chat of this account. */
    dismissedPages: string[];
    /** What was typed into the start chat and not sent, kept while the person visits the chat list or the settings. */
    draft: string;
    userId: string | undefined;
    view: View;
}

/**
 * What the panel opens on: a new chat, with the page on offer. The key comes from the account, not from `crypto`, since this
 * runs while rendering: a new key every call would remount the chat each time. Another account's key differs, so its chat
 * never reuses the earlier one's.
 */
export const startView = (userId: string | undefined): View => {
    return { key: `start:${userId ?? ""}`, threadId: null, type: "chat" };
};

export const withDismissedPage = (panel: AccountPanel, url: string): AccountPanel => {
    if (panel.dismissedPages.includes(url)) {
        return panel;
    }

    return { ...panel, dismissedPages: [...panel.dismissedPages, url] };
};

/**
 * What `userId` sees. A panel opened under another account (a sign-in from
 * another panel) is not theirs: its chat, the page context and quick prompt it
 * was seeded with, the organization picked and the pages whose offer was
 * removed. They get a fresh new chat instead. A new grant for the same user
 * keeps it all, and an open chat stays mounted.
 */
export const panelFor = (panel: AccountPanel, userId: string | undefined): AccountPanel => {
    if (panel.userId === userId) {
        return panel;
    }

    return { activeOrgId: null, dismissedPages: [], draft: "", userId, view: startView(userId) };
};

export const withDraft = (panel: AccountPanel, draft: string): AccountPanel => (panel.draft === draft ? panel : { ...panel, draft });

/**
 * The thread a new chat's first send created, for the chat `chatKey` that
 * sent it. A reply that lands after another chat opened leaves that chat alone.
 */
export const withCreatedThread = (panel: AccountPanel, chatKey: string, threadId: string): AccountPanel => {
    if (panel.view.type !== "chat" || panel.view.key !== chatKey) {
        return panel;
    }

    return { ...panel, view: { ...panel.view, threadId } };
};

/**
 * `subscribe`, applying what each request resolves to only while still
 * subscribed: a request answered after sign-out or another account's sign-in
 * (a settings read for a quick prompt) neither opens its chat nor touches the
 * notice for the next account.
 */
export const subscribeWhileCurrent = <T>(
    subscribe: (onRequest: (request: T) => void) => () => void,
    resolve: (request: T) => Promise<() => void>,
): (() => void) => {
    let current = true;
    const unsubscribe = subscribe((request) => {
        const apply = async () => {
            const update = await resolve(request);

            if (current) {
                update();
            }
        };

        void apply();
    });

    return () => {
        current = false;
        unsubscribe();
    };
};

/**
 * `withCreatedThread` on what `userId` sees. The chat that sent reports its key from what the panel shows, and `panel` can
 * still hold another account's view (the signed-out one, before the first sign-in): that has to be settled first, or the first
 * chat never gets its thread.
 */
export const withThreadFor = (panel: AccountPanel, userId: string | undefined, chatKey: string, threadId: string): AccountPanel =>
    withCreatedThread(panelFor(panel, userId), chatKey, threadId);
