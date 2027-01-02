import { EventEmitter } from "node:events";

import type { WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Box, FieldRule, PageAccess } from "./covers";
import { PageDriver } from "./driver";

const FIELD_BOX: Box = { height: 10, width: 10, x: 1, y: 1 };

/** The rule is asked about one ordinary field of the page; what it says is what the picture covers. */
vi.mock("./covers.js", async (original) => {
    return {
        ...(await original<typeof import("./covers")>()),
        findCovers: async (_access: PageAccess, rule: FieldRule) =>
            rule({ attributes: ["type", "text"], kind: "input", node: 7, process: undefined }) ? [FIELD_BOX] : [],
    };
});

/** A page's contents as the driver uses them, with a protocol that answers what a picture needs. */
const createContents = () => {
    const contents = Object.assign(new EventEmitter(), {
        attached: false,
        commands: [] as string[],
        getZoomFactor: (): number => 1,
        isDestroyed: (): boolean => false,
        isFocused: (): boolean => false,
        /** Runs when a picture is taken, as a page that goes somewhere meanwhile. */
        onShot: (): void => {},
        shots: 0,
    });
    const answers: Record<string, () => unknown> = {
        "Page.captureScreenshot": () => {
            contents.shots += 1;
            contents.onShot();

            return { data: "" };
        },
        "Page.getLayoutMetrics": () => {
            return {
                cssLayoutViewport: { clientHeight: 600, clientWidth: 800, pageX: 0, pageY: 0 },
                cssVisualViewport: { clientHeight: 600, clientWidth: 800, scale: 1 },
            };
        },
    };

    return Object.assign(contents, {
        debugger: {
            attach: (): void => {
                contents.attached = true;
            },
            detach: (): void => {
                contents.attached = false;
            },
            isAttached: (): boolean => contents.attached,
            on: (): void => {},
            removeAllListeners: (): void => {},
            sendCommand: async (method: string, _parameters?: unknown): Promise<unknown> => {
                contents.commands.push(method);

                return answers[method]?.() ?? {};
            },
        },
    });
};

type FakeContents = ReturnType<typeof createContents>;

const createDriver = (): { contents: FakeContents; driver: PageDriver } => {
    const contents = createContents();

    return { contents, driver: new PageDriver(contents as unknown as WebContents) };
};

const isDropped = (contents: FakeContents, emitted: string, type: string): boolean => {
    const event = { preventDefault: vi.fn() };

    contents.emit(emitted, event, { type });

    return event.preventDefault.mock.calls.length > 0;
};
const mouse = (contents: FakeContents, type: string): boolean => isDropped(contents, "before-mouse-event", type);
const keyboard = (contents: FakeContents, type: string): boolean => isDropped(contents, "before-input-event", type);

afterEach(() => {
    vi.useRealTimers();
});

describe("a picture of a page a person points at", () => {
    it("covers an ordinary field on every try, also after a page that came meanwhile", async () => {
        const { contents, driver } = createDriver();

        await driver.startPointing(() => false);
        // The first try is thrown away: our own view has the keyboard, so the new document does not count as the person's.
        contents.onShot = () => {
            if (contents.shots === 1) {
                contents.emit("did-navigate");
            }
        };

        const picture = await driver.picture({ everyField: true });

        expect(contents.shots).toBe(2);
        expect(picture?.covers).toEqual([FIELD_BOX]);
    });

    it("without `everyField`, an ordinary field of a page nobody worked in stays, as a recording keeps it", async () => {
        const { driver } = createDriver();

        await driver.begin(() => {}, () => false);

        await expect(driver.picture()).resolves.toMatchObject({ covers: [] });
        await expect(driver.picture({ everyField: true })).resolves.toMatchObject({ covers: [FIELD_BOX] });
    });
});

describe("a page a person points at", () => {
    it("drops its own mouse events, and takes them again half a second after pointing ends", async () => {
        vi.useFakeTimers();

        const { contents, driver } = createDriver();

        expect(mouse(contents, "mouseDown")).toBe(false);

        await driver.startPointing(() => false);

        for (const type of ["mouseDown", "mouseUp", "mouseMove", "contextMenu", "mouseWheel"]) {
            expect(mouse(contents, type), type).toBe(true);
        }

        driver.stopPointing();
        // The second click of a double-click on "Put notes in message" comes a moment after our view has gone.
        await vi.advanceTimersByTimeAsync(499);

        expect(mouse(contents, "mouseDown")).toBe(true);

        await vi.advanceTimersByTimeAsync(1);

        expect(mouse(contents, "mouseDown")).toBe(false);
    });

    it("lets an agent's own mouse through in that half second", async () => {
        const { contents, driver } = createDriver();
        const dropped: boolean[] = [];

        await driver.startPointing(() => false);
        driver.stopPointing();
        await driver.begin(
            () => {},
            () => false,
        );

        const send = contents.debugger.sendCommand;

        contents.debugger.sendCommand = async (method: string) => {
            if (method === "Input.dispatchMouseEvent") {
                dropped.push(mouse(contents, "mouseDown"));
            }

            return await send(method);
        };
        await driver.scroll("down");

        expect(dropped).toEqual([false]);
        expect(mouse(contents, "mouseDown")).toBe(true);
    });

    it("takes no key while it is pointed at, whichever it is", async () => {
        const { contents, driver } = createDriver();

        expect(keyboard(contents, "keyDown")).toBe(false);

        // Also while it still attaches, before our view is there.
        const starting = driver.startPointing(() => false);

        for (const type of ["keyDown", "rawKeyDown", "char", "keyUp"]) {
            expect(keyboard(contents, type), type).toBe(true);
        }

        await starting;
        driver.stopPointing();

        expect(keyboard(contents, "keyDown")).toBe(false);
    });

    it("cancels keys that are held, attached or not, until the person's press reaches the page, and says so once", async () => {
        vi.useFakeTimers();

        const { contents, driver } = createDriver();
        const pressed = vi.fn();

        await driver.startPointing(() => false);
        driver.stopPointing();
        driver.holdKeys(pressed);

        // A press in the half second the page still drops is not one in the page.
        expect(mouse(contents, "mouseDown")).toBe(true);
        expect(keyboard(contents, "keyDown")).toBe(true);

        vi.advanceTimersByTime(600);
        mouse(contents, "mouseMove");
        expect(keyboard(contents, "keyDown")).toBe(true);
        expect(driver.holdsKeys).toBe(true);
        expect(pressed).not.toHaveBeenCalled();

        expect(mouse(contents, "mouseDown")).toBe(false);
        mouse(contents, "mouseDown");
        expect(keyboard(contents, "keyDown")).toBe(false);
        expect(driver.holdsKeys).toBe(false);
        expect(pressed).toHaveBeenCalledOnce();
    });

    it("holds the keys of a page nobody pointed at without attaching, and gives them back when told to", () => {
        const { contents, driver } = createDriver();

        driver.holdKeys(() => {});
        expect(keyboard(contents, "keyDown")).toBe(true);
        expect(contents.attached).toBe(false);

        driver.releaseKeys();
        expect(keyboard(contents, "keyDown")).toBe(false);
    });

    it("keeps a hold from before through a start that fails", async () => {
        const { contents, driver } = createDriver();

        driver.holdKeys(() => {});
        contents.debugger.sendCommand = async () => {
            throw new Error("the page went");
        };
        await expect(driver.startPointing(() => false)).rejects.toThrow("The page changed");

        expect(keyboard(contents, "keyDown")).toBe(true);
    });

    it("lets our own turn of the wheel through", async () => {
        const { contents, driver } = createDriver();
        const dropped: boolean[] = [];

        await driver.startPointing(() => false);

        const send = contents.debugger.sendCommand;

        contents.debugger.sendCommand = async (method: string) => {
            if (method === "Input.dispatchMouseEvent") {
                dropped.push(mouse(contents, "mouseWheel"), mouse(contents, "mouseDown"));
            }

            return await send(method);
        };
        await driver.wheel(0, 100, undefined);

        expect(dropped).toEqual([false, true]);
        expect(mouse(contents, "mouseWheel")).toBe(true);
    });

    it("goes on letting the wheel through while a second turn is still on its way", async () => {
        const { contents, driver } = createDriver();
        const ends: (() => void)[] = [];

        await driver.startPointing(() => false);

        const send = contents.debugger.sendCommand;

        contents.debugger.sendCommand = async (method: string) => {
            if (method === "Input.dispatchMouseEvent") {
                await new Promise<void>((resolve) => {
                    ends.push(resolve);
                });
            }

            return await send(method);
        };

        const first = driver.wheel(0, 100, undefined);
        const second = driver.wheel(0, 100, undefined);

        await vi.waitFor(() => expect(ends).toHaveLength(2));
        ends[0]?.();
        await first;

        expect(mouse(contents, "mouseWheel")).toBe(false);

        ends[1]?.();
        await second;

        expect(mouse(contents, "mouseWheel")).toBe(true);
    });

    it("stays attached when an agent's call ends or the person takes the tab, until pointing ends", async () => {
        vi.useFakeTimers();

        const { contents, driver } = createDriver();

        await driver.begin(() => {}, () => false);
        driver.end();
        await driver.startPointing(() => false);
        await vi.advanceTimersByTimeAsync(20_000);
        driver.detach();
        driver.end();
        await vi.advanceTimersByTimeAsync(20_000);

        expect(contents.attached).toBe(true);

        driver.stopPointing();

        expect(contents.attached).toBe(false);
    });

    it("takes the wheel in a tab an agent used before, whose guard would refuse now", async () => {
        const { contents, driver } = createDriver();

        await driver.begin(
            () => {
                throw new Error("The user is pointing at things on the page.");
            },
            () => false,
        );
        driver.end();
        await driver.startPointing(() => false);
        await driver.wheel(0, 100, undefined);

        expect(contents.commands).toContain("Input.dispatchMouseEvent");
    });

    it("keeps a newer time of pointing when an older one fails to attach late", async () => {
        const { contents, driver } = createDriver();
        let fail = (_error: Error): void => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the lib this compiles against has no `withResolvers`
        const slow = new Promise<never>((_resolve, reject) => {
            fail = reject;
        });
        const send = contents.debugger.sendCommand;

        contents.debugger.sendCommand = async () => await slow;

        const older = driver.startPointing(() => false);

        driver.stopPointing();
        contents.debugger.sendCommand = send;
        await driver.startPointing(() => false);
        fail(new Error("the page went"));

        await expect(older).rejects.toThrow("The page changed");
        expect(contents.attached).toBe(true);
        expect(mouse(contents, "mouseDown")).toBe(true);
    });

    it("scrolls by at most one screen", async () => {
        const { contents, driver } = createDriver();
        const sent: { deltaX: number; deltaY: number }[] = [];

        await driver.startPointing(() => false);

        const send = contents.debugger.sendCommand;

        contents.debugger.sendCommand = async (method: string, parameters?: unknown) => {
            if (method === "Input.dispatchMouseEvent") {
                sent.push(parameters as { deltaX: number; deltaY: number });
            }

            return await send(method);
        };
        await driver.wheel(-9999, 9999, undefined);

        expect(sent).toMatchObject([{ deltaX: -800, deltaY: 600 }]);
    });
});
