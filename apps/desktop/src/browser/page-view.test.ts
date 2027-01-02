import { EventEmitter } from "node:events";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PageEvents } from "./page-view";
import { openPage } from "./page-view";

const fakes = vi.hoisted(() => {
    return { contents: undefined as unknown };
});

vi.mock("electron", () => {
    return {
        WebContentsView: class {
            public webContents = fakes.contents;
        },
    };
});
vi.mock("./session.js", () => {
    return { insistsOnTrust: async () => await false, profileSession: () => {}, registerPage: () => {} };
});
vi.mock("./agent/page-errors.js", () => {
    return { watchPageErrors: () => {} };
});

/** Contents as Electron leaves them once they are destroyed: every read of the page's state throws. */
const createContents = () => {
    const contents = Object.assign(new EventEmitter(), {
        destroyed: false,
        getTitle: () => "",
        getURL: (): string => {
            if (contents.destroyed) {
                throw new TypeError("Object has been destroyed");
            }

            return "https://example.com/";
        },
        isCrashed: () => false,
        isDestroyed: () => contents.destroyed,
        isLoadingMainFrame: () => false,
        mainFrame: { origin: "https://example.com" },
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        session: {},
        setWebRTCIPHandlingPolicy: () => {},
        setWindowOpenHandler: () => {},
    });

    return contents;
};

describe("a page that closes itself", () => {
    let contents: ReturnType<typeof createContents>;

    beforeEach(() => {
        contents = createContents();
        fakes.contents = contents;
    });

    it("is still reported closed when its question is withdrawn as it is destroyed", async () => {
        const page = openPage("person", {} as never);
        const states: string[] = [];
        const events: PageEvents = {
            mayOpen: () => false,
            onAccessLost: () => {},
            // As the panel does: the state of every tab is read on a change, a destroyed one included.
            onChange: () => {
                states.push(page.state().url);
            },
            onClosed: vi.fn(),
            onOpened: () => {},
            onShortcut: () => {},
        };

        page.listen(events);

        // A popup asks for its camera or login, then closes itself before the person answers.
        const asked = page.contents.emit("-run-dialog", { dialogType: "alert", frame: { origin: "https://example.com" }, messageText: "hi" }, vi.fn());

        expect(asked).toBeTypeOf("boolean");
        await Promise.resolve();

        contents.destroyed = true;

        expect(() => contents.emit("destroyed")).not.toThrow();
        expect(events.onClosed).toHaveBeenCalledTimes(1);
        // The panel is not asked to read a page that is gone; it was asked while the page lived, for the dialog.
        expect(states).toEqual(["https://example.com/"]);
    });
});
