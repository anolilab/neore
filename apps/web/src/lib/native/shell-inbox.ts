/**
 * What the desktop shell hands the page: application-menu commands, Quick Composer text, `neore://` drafts, files
 * dropped on the dock icon, notes on places of a page in its browser panel, the path a clicked notification opens,
 * and system-browser sign-ins. Apart from `bridge.ts` so the web build's first load never
 * carries it: only `native-bridge.tsx`, which the root loads lazily inside the shell, imports it. Every export is a
 * no-op outside the shell.
 */
import type { NativeBridge, NativeMenuCommand, NativeSignIn, UnlistenFunction } from "./bridge";
import { getNative, hasNativeCapability } from "./bridge";

const NATIVE_MENU_COMMANDS: ReadonlySet<string> = new Set<NativeMenuCommand>(["new-chat", "settings"]);

/** Calls `handler` with each application-menu command; unknown commands are dropped. A no-op without `menu-commands`. */
export const onNativeMenuCommand = (handler: (command: NativeMenuCommand) => void): UnlistenFunction => {
    if (!hasNativeCapability("menu-commands")) {
        return () => {};
    }

    return (
        getNative()?.onMenuCommand?.((command: string) => {
            if (NATIVE_MENU_COMMANDS.has(command)) {
                handler(command as NativeMenuCommand);
            }
        }) ?? (() => {})
    );
};

/** Calls `handler` each time the computer wakes from sleep. A no-op without `wake`: a shell from before the event sends nothing. */
export const onNativeWake = (handler: () => void): UnlistenFunction => {
    if (!hasNativeCapability("wake")) {
        return () => {};
    }

    return getNative()?.onWake?.(handler) ?? (() => {});
};

/** Takes (and clears) the text of a deep link the shell is holding for the composer, if any. */
export const takePendingDraft = async (): Promise<string | undefined> => {
    try {
        const text = await getNative()?.takePendingDraft?.();

        return typeof text === "string" && text.trim() !== "" ? text : undefined;
    } catch {
        return undefined;
    }
};

/** Takes (and clears) the text the shell is holding for a new chat, if any. */
export const takePendingCompose = async (): Promise<string | undefined> => {
    try {
        const text = await getNative()?.takePendingCompose();

        return typeof text === "string" && text.trim() !== "" ? text : undefined;
    } catch {
        return undefined;
    }
};

/** Takes (and clears) the in-app path a clicked notification named, if the shell is holding one. */
export const takePendingNavigate = async (): Promise<string | undefined> => {
    try {
        const path = await getNative()?.takePendingNavigate?.();

        // The shell checked it; a path is still only ever a path of this site.
        return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") ? path : undefined;
    } catch {
        return undefined;
    }
};

/** Takes (and clears) the files the shell was handed on the dock icon, as `File`s. */
export const takePendingFiles = async (): Promise<File[]> => {
    try {
        const files = await getNative()?.takePendingFiles?.();

        return (files ?? []).map(({ data, name }) => new File([data], name));
    } catch {
        return [];
    }
};

/**
 * Pulls what the shell holds once on subscribe (a value that arrived before the
 * page listened) and again on every `listen` notification. `listen` returns
 * `undefined` when the shell does not offer that event, and then nothing is pulled.
 */
const onNativePending = <T>(
    listen: (listener: () => void) => UnlistenFunction | undefined,
    take: () => Promise<T | undefined>,
    handler: (value: T) => void,
): UnlistenFunction => {
    let disposed = false;

    const drain = async () => {
        const value = await take();

        if (value !== undefined && !disposed) {
            handler(value);
        }
    };

    const stop = listen(() => {
        void drain();
    });

    if (stop === undefined) {
        return () => {};
    }

    void drain();

    return () => {
        disposed = true;
        stop();
    };
};

/**
 * Calls `handler` with each batch of files the shell is handed (the dock icon),
 * including a batch that arrived before the page loaded. Returns the unsubscribe function.
 * `accountAtStart` is read when a batch starts to be taken from the shell and handed over with it, so an account
 * switch while the shell answers never tags the files with the account that arrived after them.
 */
export const onNativeFiles = (
    handler: (files: File[], accountId: string | undefined) => void,
    accountAtStart: () => string | undefined = () => undefined,
    // Called with the number of files a batch held when it was let go (it arrived across an account switch).
    onDiscarded: (count: number) => void = () => {},
): UnlistenFunction =>
    onNativePending(
        (listener) => getNative()?.onFiles?.(listener),
        async () => {
            // Before the shell is asked: the account the drop was made under, whatever happens while it answers.
            const accountId = accountAtStart();
            const files = await takePendingFiles();

            if (files.length === 0) {
                return undefined;
            }

            // The shell joins the drops it holds: across an account switch while it answered, the batch can hold drops of
            // both accounts, so it goes to neither. A drop made before the session was known (no account) is not a switch.
            if (accountId !== undefined && accountAtStart() !== accountId) {
                onDiscarded(files.length);

                return undefined;
            }

            return { accountId, files };
        },
        ({ accountId, files }) => handler(files, accountId),
    );

/**
 * Calls `handler` with each batch of page notes the person put in the message, as the shell gave it (unread: the handler checks it), with the
 * account signed in when it was taken. Subscribing is what tells the shell this page takes them. Returns the unsubscribe function; a no-op
 * without `page-notes`.
 */
export const onNativePageNotes = (
    handler: (batch: unknown, accountId: string | undefined) => void,
    accountAtStart: () => string | undefined,
): UnlistenFunction => {
    if (!hasNativeCapability("page-notes")) {
        return () => {};
    }

    return onNativePending(
        (listener) => getNative()?.onPageNotes?.(listener),
        async () => {
            const accountId = accountAtStart();

            try {
                const batch = await getNative()?.takePageNotes?.();

                return batch === undefined || batch === null ? undefined : { accountId, batch };
            } catch {
                return undefined;
            }
        },
        ({ accountId, batch }) => handler(batch, accountId),
    );
};

/** Says what became of a batch: a fixed word, never free text and never a chat's name. */
export const settleNativePageNotes = async (answer: { id: string; result: string }): Promise<void> => {
    try {
        await getNative()?.settlePageNotes?.(answer);
    } catch {
        // The shell counts no answer as not added.
    }
};

/**
 * Calls `handler` with every text the shell hands over (Quick Composer, a
 * `neore://new?text=` link, a share), including one that arrived before the
 * page loaded. Returns the unsubscribe function.
 */
export const onNativeCompose = (handler: (text: string) => void): UnlistenFunction =>
    onNativePending((listener) => getNative()?.onCompose(listener), takePendingCompose, handler);

/**
 * Calls `handler` with the text of every `neore://new?text=` link, including one that arrived before the page
 * loaded. The text is for the composer to show and the user to send: a link never sends it.
 */
export const onNativeDraft = (handler: (text: string) => void): UnlistenFunction =>
    onNativePending((listener) => getNative()?.onDraft?.(listener), takePendingDraft, handler);

/**
 * Calls `handler` with the in-app path of every clicked notification, including one clicked before the page listened
 * (the window was closed or still loading). Returns the unsubscribe function.
 */
export const onNativeNavigate = (handler: (path: string) => void): UnlistenFunction =>
    onNativePending((listener) => getNative()?.onNavigate?.(listener), takePendingNavigate, handler);

/** Only a shell that advertises `sign-in` has the flow; anywhere else every sign-in call is a no-op. */
const getSignInBridge = (): NativeBridge | undefined => {
    const native = getNative();

    return native?.capabilities.includes("sign-in") ? native : undefined;
};

/** Takes (and clears) the sign-in the shell is holding for this page, if any. */
export const takePendingSignIn = async (): Promise<NativeSignIn | undefined> => {
    try {
        const signIn = await getSignInBridge()?.takePendingSignIn();

        return signIn ?? undefined;
    } catch {
        return undefined;
    }
};

/**
 * Calls `handler` with each browser sign-in the shell receives, including one
 * that arrived before the page subscribed. Returns the unsubscribe function.
 */
export const onNativeSignIn = (handler: (signIn: NativeSignIn) => void): UnlistenFunction =>
    onNativePending((listener) => getSignInBridge()?.onSignIn(listener), takePendingSignIn, handler);

/** Opens the system browser on the sign-in page (the shell does the same when Google is opened in the window). */
export const startNativeBrowserSignIn = async (): Promise<void> => {
    try {
        await getSignInBridge()?.startBrowserSignIn();
    } catch {
        // Best-effort: the browser did not open; the user can sign in another way.
    }
};

/**
 * The app-origin endpoint that exchanges the code and sets the session cookie
 * (`backend/lunora/auth/client-grant-cookie.ts`, reached through the app's
 * `/api/auth/*` proxy, so the cookie lands on THIS origin).
 */
export const NATIVE_SIGN_IN_COOKIE_PATH = "/api/auth/client-grant/cookie";

/** Exchanges a browser sign-in for a session cookie on this origin. Resolves whether it worked. */
export const completeNativeSignIn = async (signIn: NativeSignIn, fetchImpl: typeof fetch = fetch): Promise<boolean> => {
    try {
        const response = await fetchImpl(NATIVE_SIGN_IN_COOKIE_PATH, {
            body: JSON.stringify({ code: signIn.code, codeVerifier: signIn.codeVerifier, redirectUri: signIn.redirectUri }),
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            method: "POST",
        });

        await response.body?.cancel();

        return response.ok;
    } catch {
        return false;
    }
};
