import { describe, expect, it, vi } from "vitest";

import type { NotificationHandle } from "./notifier.js";
import { createShellNotifier, MAX_NOTIFICATION_PATH, notificationTarget } from "./notifier.js";

const origin = new URL("https://neore.ai");
const SCRIPT_URL = ["java", "script:alert(1)"].join("");

class FakeNotification implements NotificationHandle {
    public readonly listeners = new Map<string, () => void>();

    public readonly options: { body?: string; title: string };

    public shown = false;

    public constructor(options: { body?: string; title: string }) {
        this.options = options;
    }

    public onClick(listener: () => void): void {
        this.listeners.set("click", listener);
    }

    public onClose(listener: () => void): void {
        this.listeners.set("close", listener);
    }

    public show(): void {
        this.shown = true;
    }
}

const setup = (looking = false) => {
    const created: FakeNotification[] = [];
    const open = vi.fn();
    const state = { looking };
    const notifier = createShellNotifier({
        create: (options) => {
            const notification = new FakeNotification(options);

            created.push(notification);

            return notification;
        },
        isUserLooking: () => state.looking,
        open,
        origin,
    });

    return { created, notifier, open, state };
};

describe(notificationTarget, () => {
    it.each([
        ["/chat/abc", "/chat/abc"],
        ["/chat/abc?x=1#top", "/chat/abc?x=1#top"],
        ["/dashboard/settings/privacy", "/dashboard/settings/privacy"],
    ])("accepts %s", (input, expected) => {
        expect(notificationTarget(origin, input)).toBe(expected);
    });

    it.each([
        ["//evil.example"],
        ["//evil.example/chat"],
        ["https://evil.example/chat"],
        [SCRIPT_URL],
        [String.raw`/\evil.example`],
        ["/\t/evil.example"],
        ["chat/abc"],
        [""],
        [undefined],
        [42],
        [null],
        [{ path: "/chat" }],
        [`/${"a".repeat(MAX_NOTIFICATION_PATH)}`],
    ])("refuses %s", (input) => {
        expect(notificationTarget(origin, input)).toBeUndefined();
    });
});

describe("createShellNotifier", () => {
    it("opens the named path when the notification is clicked", () => {
        const { created, notifier, open } = setup();

        notifier.fromPage({ body: "Chat", path: "/chat/abc", title: "A question is waiting for you" });

        expect(created).toHaveLength(1);
        expect(created[0]?.shown).toBe(true);

        created[0]?.listeners.get("click")?.();

        expect(open).toHaveBeenCalledExactlyOnceWith("/chat/abc");
    });

    it("still shows the window on a click when no path was named, and for the shell's own notices", () => {
        const { created, notifier, open } = setup();

        notifier.fromPage({ title: "Reply ready" });
        notifier.system("Neore update installed", "restart");

        for (const notification of created) {
            notification.listeners.get("click")?.();
        }

        expect(open).toHaveBeenNthCalledWith(1, undefined);
        expect(open).toHaveBeenNthCalledWith(2, undefined);
    });

    it("opens what a notice of the shell's own is about, when it is about another window", () => {
        const { created, notifier, open } = setup();
        const openOther = vi.fn();

        notifier.system("Started by the API key “CI”", "Claude works in neore.", openOther);
        created[0]?.listeners.get("click")?.();

        expect(openOther).toHaveBeenCalledOnce();
        expect(open).not.toHaveBeenCalled();
    });

    it("drops a path that points anywhere but the site, and still shows the notification", () => {
        const { created, notifier, open } = setup();

        for (const path of ["//evil.example", "https://evil.example", SCRIPT_URL, String.raw`/\evil.example`]) {
            notifier.fromPage({ path, title: "x" });
        }

        expect(created).toHaveLength(4);

        for (const notification of created) {
            notification.listeners.get("click")?.();
        }

        expect(open.mock.calls).toStrictEqual([[undefined], [undefined], [undefined], [undefined]]);
    });

    it("shows a notification once per dedupe key", () => {
        const { created, notifier } = setup();

        notifier.fromPage({ dedupeKey: "n1", title: "a" });
        notifier.fromPage({ dedupeKey: "n1", title: "a" });
        notifier.fromPage({ dedupeKey: "n2", title: "b" });
        notifier.fromPage({ title: "no key" });
        notifier.fromPage({ title: "no key" });

        expect(created.map((notification) => notification.options.title)).toStrictEqual(["a", "b", "no key", "no key"]);
    });

    it("still dedupes on the legacy `tag` an older page sends", () => {
        const { created, notifier } = setup();

        notifier.fromPage({ tag: "n1", title: "a" });
        notifier.fromPage({ tag: "n1", title: "a" });
        notifier.fromPage({ tag: "n2", title: "b" });

        expect(created.map((notification) => notification.options.title)).toStrictEqual(["a", "b"]);
    });

    it("uses `dedupeKey` over `tag` when a call carries both, and shares one memory between the two names", () => {
        const { created, notifier } = setup();

        notifier.fromPage({ dedupeKey: "n1", tag: "other", title: "a" });
        // Same `dedupeKey`, a different `tag`: a repeat.
        notifier.fromPage({ dedupeKey: "n1", tag: "another", title: "a" });
        // A new `dedupeKey` with the first call's `tag`: not a repeat, since `tag` is not read when `dedupeKey` is there.
        notifier.fromPage({ dedupeKey: "n2", tag: "other", title: "b" });
        // A page that sends only the legacy name for a key the new name already used is a repeat too.
        notifier.fromPage({ tag: "n1", title: "a" });

        expect(created.map((notification) => notification.options.title)).toStrictEqual(["a", "b"]);
    });

    it("forgets the oldest dedupe keys, so the memory stays bounded", () => {
        const { created, notifier } = setup();

        for (let index = 0; index < 250; index += 1) {
            notifier.fromPage({ dedupeKey: `t${index}`, title: "x" });
        }

        notifier.fromPage({ dedupeKey: "t0", title: "x" });
        notifier.fromPage({ dedupeKey: "t249", title: "x" });

        expect(created).toHaveLength(251);
    });

    it("drops a notification while the person is looking, unless the page says the chat is not the one on screen", () => {
        const { created, notifier, state } = setup(true);

        notifier.fromPage({ dedupeKey: "a", title: "x" });
        notifier.fromPage({ alwaysShow: false, dedupeKey: "a", title: "x" });

        expect(created).toHaveLength(0);

        notifier.fromPage({ alwaysShow: true, dedupeKey: "a", title: "waiting" });

        expect(created).toHaveLength(1);

        // The dropped ones did not use up the key: the same one shows once the person looks away.
        state.looking = false;
        notifier.fromPage({ dedupeKey: "b", title: "later" });

        expect(created).toHaveLength(2);
    });

    it("refuses a payload without a title", () => {
        const { notifier } = setup();

        expect(() => notifier.fromPage({ body: "x" })).toThrow(TypeError);
        expect(() => notifier.fromPage(undefined)).toThrow(TypeError);
        expect(() => notifier.fromPage({ title: " ".repeat(3) })).toThrow("title is required");
    });

    it("clamps the title and the body", () => {
        const { created, notifier } = setup();

        notifier.fromPage({ body: "b".repeat(1000), title: "t".repeat(500) });

        expect(created[0]?.options.title).toHaveLength(120);
        expect(created[0]?.options.body).toHaveLength(300);
    });

    it("keeps the words the page chose, so a locked chat's generic wording reaches the screen as sent", () => {
        const { created, notifier } = setup();

        notifier.fromPage({ body: "Locked chat", path: "/chat/abc", title: "A question is waiting for you" });

        expect(created[0]?.options).toStrictEqual({ body: "Locked chat", title: "A question is waiting for you" });
    });
});
