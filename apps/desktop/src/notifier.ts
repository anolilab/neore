/**
 * The shell's system notifications. The page asks through `neoreNative.notify` and may name an in-app PATH to open
 * when the notification is clicked; the shell's own notices (tray, updater) carry none. A click always brings the main
 * window forward, and when it names a path, hands it to the page (`main.ts#handOffNavigate`).
 *
 * Kept apart from `main.ts` so the click, the path check and the dedupe run in a unit test with no Electron.
 */
import { clampText, isSameOrigin } from "./site.js";

/** The slice of `Electron.Notification` this module uses; `main.ts` adapts the real one (its `on` is overloaded per event). */
export interface NotificationHandle {
    onClick: (listener: () => void) => void;
    onClose: (listener: () => void) => void;
    show: () => void;
}

export interface ShellNotifierDependencies {
    create: (options: { body?: string; title: string }) => NotificationHandle;
    /** Whether the person is looking at the app: the main window is focused and visible. */
    isUserLooking: () => boolean;
    /** A notification was clicked: show the main window, and open `path` in it when there is one. */
    open: (path: string | undefined) => void;
    /** The site origin: a path that resolves to any other origin is refused. */
    origin: URL;
}

/** Longest path the page may name; longer is refused rather than cut, since a cut path points somewhere else. */
export const MAX_NOTIFICATION_PATH = 2048;

const MAX_TITLE = 120;
const MAX_BODY = 300;
const MAX_DEDUPE_KEY = 200;
/** How many keys are remembered: enough that a re-render never repeats an alert, bounded so a long session does not grow. */
const MAX_REMEMBERED_KEYS = 200;

/**
 * The in-app target of a notification, as `pathname + search + hash`, or `undefined` when the page's value is not one.
 * The same rule as `apps/web/public/push-sw.js`: it starts with one `/` and resolves, against the site, to the site.
 * The resolve is the check that catches `/\evil.example` (the URL parser reads the backslash as a slash).
 */
export const notificationTarget = (origin: URL, value: unknown): string | undefined => {
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_NOTIFICATION_PATH || !value.startsWith("/") || value.startsWith("//")) {
        return undefined;
    }

    try {
        const resolved = new URL(value, origin);

        return isSameOrigin(origin, resolved) ? `${resolved.pathname}${resolved.search}${resolved.hash}` : undefined;
    } catch {
        return undefined;
    }
};

export const createShellNotifier = (dependencies: ShellNotifierDependencies) => {
    // A notification the app no longer references can be collected, and its click with it: held until clicked or closed.
    // eslint-disable-next-line sonarjs/no-unused-collection -- the set exists to keep the references alive
    const live = new Set<NotificationHandle>();
    // Insertion order is the eviction order.
    const shownKeys = new Set<string>();

    const present = (title: string, body: string | undefined, open: () => void): void => {
        const notification = dependencies.create({ body, title });

        live.add(notification);
        notification.onClick(() => {
            live.delete(notification);
            open();
        });
        notification.onClose(() => {
            live.delete(notification);
        });
        notification.show();
    };

    const remember = (key: string): void => {
        shownKeys.add(key);

        if (shownKeys.size > MAX_REMEMBERED_KEYS) {
            const [oldest] = shownKeys;

            shownKeys.delete(oldest as string);
        }
    };

    return {
        /**
         * The page's `notify` call, after the sender is trusted. Throws on a payload without a title. A page-chosen
         * `alwaysShow` (a run waits for an answer in a chat the person is not looking at) shows it while the window has
         * focus; otherwise it is dropped then. A repeated `dedupeKey` is shown once, ever.
         */
        fromPage: (payload: unknown): void => {
            // `tag` is the legacy name of `dedupeKey`, sent by web pages older than the rename: read it only when `dedupeKey` is absent.
            const { alwaysShow, body, dedupeKey, path, tag, title } = (payload ?? {}) as Record<string, unknown>;

            if (typeof title !== "string") {
                throw new TypeError("notify: title is required");
            }

            const clampedTitle = clampText(title, MAX_TITLE);

            if (clampedTitle === "") {
                throw new Error("notify: title is required");
            }

            if (alwaysShow !== true && dependencies.isUserLooking()) {
                return;
            }

            const rawKey = typeof dedupeKey === "string" ? dedupeKey : tag;
            const clampedKey = typeof rawKey === "string" ? clampText(rawKey, MAX_DEDUPE_KEY) : "";

            if (clampedKey !== "") {
                if (shownKeys.has(clampedKey)) {
                    return;
                }

                remember(clampedKey);
            }

            const clampedBody = typeof body === "string" ? clampText(body, MAX_BODY) : "";

            const target = notificationTarget(dependencies.origin, path);

            present(clampedTitle, clampedBody || undefined, () => dependencies.open(target));
        },
        /** A notice of the shell's own (tray, updater): clicking it shows the main window, or runs `open` when the notice is about another one. */
        system: (title: string, body?: string, open: () => void = () => dependencies.open(undefined)): void => {
            present(title, body, open);
        },
    };
};
