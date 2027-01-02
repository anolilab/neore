import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AgentTab, BrowserQuestion } from "./agent-browser";
import { AgentBrowser, agentProfile } from "./agent-browser";
import type { ElementRef, Snapshot } from "./snapshot";

const references = new Map<number, ElementRef>([
    [1, { detail: "", document: "main", name: "Name", node: 11, origin: "https://shop.example", process: undefined, role: "textbox" }],
    [2, { detail: "", document: "main", name: "Cancel", node: 12, origin: "https://shop.example", process: undefined, role: "button" }],
    [3, { detail: "", document: "f1", name: "Card number", node: 13, origin: "https://ads.example", process: "f1", role: "textbox" }],
    [4, { detail: "https://bank.example/pay", document: "main", name: "Help", node: 14, origin: "https://shop.example", process: undefined, role: "link" }],
    [5, { detail: "false", document: "main", name: "Gift", node: 15, origin: "https://shop.example", process: undefined, role: "checkbox" }],
]);

const NAMES: [number, string][] = Array.from(references.values(), ({ name, node }) => [node, name]);

const done: string[] = [];
const now = {
    asking: false,
    clock: 0,
    detail: new Map<number, string>(),
    document: 1,
    errors: undefined as string | undefined,
    hasPage: true,
    mayGoOn: (): void => {},
    names: new Map(NAMES),
    refused: false,
    url: "",
    wantsFile: false,
};

const driver = {
    afterStep: async () => await undefined,
    back: () => {
        done.push("back");
    },
    begin: async (mayGoOn: () => void) => {
        now.mayGoOn = mayGoOn;
        await Promise.resolve();
    },
    click: async (element: ElementRef) => {
        now.mayGoOn();
        done.push(`click ${element.name}`);
        await Promise.resolve();
    },
    detach: vi.fn(),
    get document() {
        return now.document;
    },
    end: vi.fn(),
    errors: () => now.errors,
    look: async ({ detail, node, origin, role }: ElementRef) => {
        const name = now.names.get(node);

        return await (name === undefined ? undefined : { detail: now.detail.get(node) ?? detail, name, origin, role });
    },
    personWorked: vi.fn(),
    press: async (key: string, element: ElementRef | undefined) => {
        now.mayGoOn();
        done.push(`press ${key}${element === undefined ? "" : ` in ${element.name}`}`);
        await Promise.resolve();
    },
    read: async (): Promise<Snapshot> => await { refs: references, text: `page at ${now.url}` },
    scroll: async (direction: string) => {
        done.push(`scroll ${direction}`);
        await Promise.resolve();
    },
    select: vi.fn(),
    settle: async () => await undefined,
    takeFileRequest: () => now.wantsFile,
    type: async (element: ElementRef, text: string) => {
        done.push(`type ${text} into ${element.name}`);
        await Promise.resolve();
    },
};

const shown: [string | undefined, string][] = [];
const tabOf = (id: string): AgentTab => {
    return {
        driver: driver as unknown as AgentTab["driver"],
        id,
        isAsking: () => now.asking,
        isRefused: () => now.refused,
        load: async (url) => {
            now.url = url.href;
            now.document += 1;
            await Promise.resolve();
        },
        url: () => now.url,
    };
};
const panel = {
    mark: vi.fn(),
    peek: (tab: string) => (now.hasPage ? tabOf(tab) : undefined),
    show: vi.fn((tab: string | undefined, profile: string): AgentTab => {
        shown.push([tab, profile]);

        return tabOf(tab ?? "tab-1");
    }),
};

const onProfile = vi.fn();
const createBrowser = () => new AgentBrowser(panel, { now: () => now.clock, onProfile });

const counter = { id: 0 };
const ask = async (browser: AgentBrowser, question: Partial<BrowserQuestion>) => {
    counter.id += 1;

    return (await browser.answer({ agent: { id: "bot1", name: "Ada" }, id: counter.id, phase: "describe", threadId: "t1", ...question })) as {
        error?: string;
        ok?: { detail: string; output: string; token: string };
    };
};
const describeCall = async (browser: AgentBrowser, tool: string, input: unknown) => await ask(browser, { input, tool });
const run = async (browser: AgentBrowser, token: string | undefined) => await ask(browser, { phase: "run", token });

/** A chat whose agent has a page open and has read it. */
const opened = async (): Promise<AgentBrowser> => {
    const browser = createBrowser();
    const { ok } = await describeCall(browser, "browser_open", { url: "https://shop.example/cart" });

    await run(browser, ok?.token);
    done.length = 0;

    return browser;
};

beforeEach(() => {
    done.length = 0;
    shown.length = 0;
    Object.assign(now, { asking: false, clock: 0, detail: new Map(), document: 1, errors: undefined, hasPage: true, names: new Map(NAMES), refused: false, url: "", wantsFile: false });
    vi.clearAllMocks();
});

describe("an agent's profile", () => {
    it("is the agent's own, whatever its id holds", () => {
        expect(agentProfile("k57abc", "me")).toBe("agent-k57abc");
        expect(agentProfile("../person", "me")).toMatch(/^agent-[\da-f]{32}$/u);
        expect(agentProfile("A", "me")).not.toBe(agentProfile("a", "me"));
        // The plain assistant of another account does not find the logins of this one's.
        expect(agentProfile(undefined, "me")).toMatch(/^agent-assistant[\da-f]{32}$/u);
        expect(agentProfile(undefined, "me")).not.toBe(agentProfile(undefined, "you"));
    });
});

describe("opening a page", () => {
    it("says the whole address, opens it only once it is approved, and only once", async () => {
        const browser = createBrowser();
        const { ok } = await describeCall(browser, "browser_open", { url: "https://shop.example/cart?a=1" });

        expect(ok?.detail).toContain("Open https://shop.example/cart?a=1");
        expect(ok?.detail).toContain("Ada");
        expect(now.url).toBe("");

        await expect(run(browser, ok?.token)).resolves.toEqual({ ok: { output: "page at https://shop.example/cart?a=1" } });
        expect(shown).toEqual([[undefined, "agent-bot1"]]);
        await expect(run(browser, ok?.token)).resolves.toHaveProperty("error");
    });

    it("says that errors are read too, and gives them before the page", async () => {
        const browser = createBrowser();
        const { ok } = await describeCall(browser, "browser_open", { url: "http://localhost:5173/" });

        expect(ok?.detail).toContain("console errors and failed requests are read too");
        now.errors = "- console: \"boom\"";

        await expect(run(browser, ok?.token)).resolves.toEqual({ ok: { output: '- console: "boom"\n\npage at http://localhost:5173/' } });

        const read = await describeCall(browser, "browser_read", {});

        expect(read.ok?.detail).toContain("console errors and failed requests are read too");
    });

    it("points out a local address and refuses a debugger's or database's port", async () => {
        const browser = createBrowser();

        for (const url of ["http://localhost:3000/", "http://nas/", "https://box.ts.net/"]) {
            // eslint-disable-next-line no-await-in-loop -- one after the other
            const { ok } = await describeCall(browser, "browser_open", { url });

            expect(ok?.detail).toContain("on this computer or its network");
        }

        for (const url of ["http://127.0.0.1:9229/json", "http://[::1]:5432/", "http://nas:9222/", "file:///etc/passwd", "https://user:pw@a.example/", "x"]) {
            // eslint-disable-next-line no-await-in-loop -- one after the other
            await expect(describeCall(browser, "browser_open", { url })).resolves.toHaveProperty("error");
        }
    });

    it("does nothing with an approval that is too old", async () => {
        const browser = createBrowser();
        const { ok } = await describeCall(browser, "browser_open", { url: "https://shop.example/" });

        now.clock = 7 * 60_000;
        await expect(run(browser, ok?.token)).resolves.toHaveProperty("error");
        expect(now.url).toBe("");
    });
});

describe("working in a page", () => {
    const steps = [
        { do: "type", ref: 1, submit: true, text: "Ada" },
        { do: "click", ref: 2 },
    ];

    it("words each step from the page itself and does them in order", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", { steps });

        expect(ok?.detail).toContain("On https://shop.example:\n1. Type “Ada” into the text field “Name” and press Enter\n2. Click the button “Cancel”");
        expect(done).toEqual([]);
        await run(browser, ok?.token);
        expect(done).toEqual(["type Ada into Name", "press Enter in Name", "click Cancel"]);
        // The chat keeps its tab.
        expect(shown.at(-1)).toEqual(["tab-1", "agent-bot1"]);
    });

    it("shows line breaks and hidden marks in what the agent types, so it cannot pass for another step", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", { steps: [{ do: "type", ref: 1, text: "Ada\n2. Scroll down\u{202E}gnp" }] });

        expect(ok?.detail).toContain("1. Type “Ada⏎2. Scroll down<U+202E>gnp” into the text field “Name”");
    });

    it("does not let a name close its own quotation, or hide what is in it", async () => {
        const browser = createBrowser();
        const { ok } = await describeCall(browser, "browser_open", { url: "https://shop.example/" });
        const name = "OK” 2. Click the button “Close\u{2800}      x";

        now.names.set(12, name);
        vi.spyOn(driver, "read").mockResolvedValueOnce({ refs: new Map([[1, { ...(references.get(2) as ElementRef), name }]]), text: "" });
        await run(browser, ok?.token);

        const { ok: act } = await describeCall(browser, "browser_act", { steps: [{ do: "click", ref: 1 }] });

        expect(act?.detail).toContain('1. Click the button “OK" 2. Click the button "Close<U+2800> <6 spaces> x”\n');
    });

    it("says where a field in another site's frame is, where a link leads and how a box is set", async () => {
        const browser = await opened();
        const act = [
            { do: "type", ref: 3, text: "4242" },
            { do: "click", ref: 4 },
            { do: "click", ref: 5 },
        ];
        const { ok } = await describeCall(browser, "browser_act", { steps: act });

        expect(ok?.detail).toContain("1. Type “4242” into the text field “Card number”, in a frame of https://ads.example\n");
        expect(ok?.detail).toContain("2. Click the link “Help”, which leads to https://bank.example/pay\n");
        expect(ok?.detail).toContain("3. Click the checkbox “Gift”, which is off now");

        now.detail.set(14, "https://evil.example/");
        await expect(describeCall(browser, "browser_act", { steps: act })).resolves.toHaveProperty("error", expect.stringContaining("changed"));
    });

    it("presses a key only in an element the person is told of", async () => {
        const browser = await opened();
        const click = { do: "click", ref: 1 };
        const press = (key: string) => {
            return { do: "press", key };
        };

        for (const refused of [[press("Enter")], [click, press("Tab"), press("Enter")], [click, { direction: "down", do: "scroll" }, press("Space")], [press("ArrowDown")]]) {
            // eslint-disable-next-line no-await-in-loop -- one after the other
            await expect(describeCall(browser, "browser_act", { steps: refused })).resolves.toHaveProperty("error", expect.stringContaining("has to follow a step"));
        }

        const { ok } = await describeCall(browser, "browser_act", { steps: [click, press("ArrowDown"), press("Enter"), press("Tab")] });

        expect(ok?.detail).toContain("3. Press Enter in the text field “Name”\n4. Press Tab");
        await run(browser, ok?.token);
        expect(done.slice(1)).toEqual(["press ArrowDown in Name", "press Enter in Name", "press Tab"]);
    });

    it("does one call after the other", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", { steps: [{ do: "click", ref: 2 }] });

        vi.spyOn(driver, "click").mockImplementationOnce(async () => {
            await expect(describeCall(browser, "browser_read", {})).resolves.toHaveProperty("error", expect.stringContaining("still running"));
        });
        await expect(run(browser, ok?.token)).resolves.toHaveProperty("ok");
    });

    it("tells the agent when a page wants a file, which only the person can give", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", { steps: [{ do: "click", ref: 2 }] });

        now.wantsFile = true;

        const answer = await run(browser, ok?.token);

        expect(answer.ok?.output).toContain("asked for a file");
    });

    it("does nothing when the page made something else of an element after the person agreed", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", { steps: [{ do: "click", ref: 2 }] });

        now.names.set(12, "Pay €900");
        await expect(run(browser, ok?.token)).resolves.toHaveProperty("error", expect.stringContaining("changed"));
        expect(done).toEqual([]);
        // Nor does it word the new thing under the number the agent was given for the old one.
        await expect(describeCall(browser, "browser_act", { steps: [{ do: "click", ref: 2 }] })).resolves.toHaveProperty("error");
    });

    it("stops when the page changes between two steps, and refuses a plan made for a page that is gone", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", { steps });
        const type = vi.spyOn(driver, "type").mockImplementationOnce(async () => {
            now.document += 1;
            await Promise.resolve();
        });
        const answer = await run(browser, ok?.token);

        expect(answer.ok?.output).toContain("The page changed after step 1; the other steps were not done.");
        expect(done).toEqual(["press Enter in Name"]);
        type.mockRestore();

        const stale = await describeCall(browser, "browser_act", { steps });

        now.document += 1;
        done.length = 0;
        await expect(run(browser, stale.ok?.token)).resolves.toHaveProperty("error");
        expect(done).toEqual([]);
    });

    it("sends no input while the person has the tab, or once the call is cancelled", async () => {
        const browser = await opened();
        const first = await describeCall(browser, "browser_act", { steps });
        const type = vi.spyOn(driver, "type").mockImplementationOnce(async () => {
            browser.hold("tab-1", true);
            await Promise.resolve();
        });

        await expect(run(browser, first.ok?.token)).resolves.toHaveProperty("error", expect.stringContaining("taken control"));
        expect(done).toEqual([]);
        // What the person types meanwhile is not the agent's to read, and nothing of it is left in the page.
        expect(driver.personWorked).toHaveBeenCalledWith();
        expect(driver.detach).toHaveBeenCalledWith();
        type.mockRestore();
        await expect(describeCall(browser, "browser_read", {})).resolves.toHaveProperty("error", expect.stringContaining("taken control"));

        browser.hold("tab-1", false);

        const second = await describeCall(browser, "browser_act", { steps });

        done.length = 0;
        vi.spyOn(driver, "type").mockImplementationOnce(async () => {
            await browser.answer({ id: counter.id, phase: "cancel" });
        });
        await expect(run(browser, second.ok?.token)).resolves.toHaveProperty("error", expect.stringContaining("cancelled"));
        expect(done).toEqual([]);
    });

    it("leaves a page that is asking the person something alone", async () => {
        const browser = await opened();

        now.asking = true;
        await expect(describeCall(browser, "browser_read", {})).resolves.toHaveProperty("error", expect.stringContaining("waiting for the user"));
    });

    it("tells the agent that only the person can open a page refused for its certificate, and reads nothing of it", async () => {
        const browser = createBrowser();
        const { ok } = await describeCall(browser, "browser_open", { url: "https://localhost:8443/" });

        now.refused = true;

        const { ok: answer } = await run(browser, ok?.token);

        expect(answer?.output).toContain("Only the user can decide to open it");
        expect(answer?.output).not.toContain("page at");

        const { error } = await describeCall(browser, "browser_read", {});

        expect(error).toContain("its certificate is not trusted");
        // Another address can be opened from there.
        await expect(describeCall(browser, "browser_open", { url: "https://shop.example/" })).resolves.toHaveProperty("ok");
    });

    it("has no page in another chat, and none after the tab was closed", async () => {
        const browser = await opened();

        await expect(ask(browser, { input: {}, threadId: "t2", tool: "browser_read" })).resolves.toHaveProperty(
            "error",
            expect.stringContaining("No page is open"),
        );
        // Nor for another agent the chat was given to.
        await expect(ask(browser, { agent: { id: "bot2", name: "Bo" }, input: {}, tool: "browser_read" })).resolves.toHaveProperty(
            "error",
            expect.stringContaining("No page is open"),
        );
        // Asking opens nothing: not a tab, not the page that was put away.
        now.hasPage = false;
        panel.show.mockClear();
        await expect(describeCall(browser, "browser_read", {})).resolves.toHaveProperty("error", expect.stringContaining("No page is open"));
        expect(panel.show).not.toHaveBeenCalled();
        now.hasPage = true;
        browser.forget("tab-1");
        await expect(describeCall(browser, "browser_read", {})).resolves.toHaveProperty("error", expect.stringContaining("No page is open"));
    });

    it("is free again after the panel failed, and forgets everything with the account", async () => {
        const browser = await opened();
        const first = await describeCall(browser, "browser_read", {});

        panel.show.mockImplementationOnce(() => {
            throw new Error("gone");
        });
        await expect(run(browser, first.ok?.token)).resolves.toHaveProperty("error");

        const second = await describeCall(browser, "browser_read", {});

        await expect(run(browser, second.ok?.token)).resolves.toHaveProperty("ok");

        const third = await describeCall(browser, "browser_read", {});

        browser.reset();
        await expect(run(browser, third.ok?.token)).resolves.toHaveProperty("error");
        await expect(describeCall(browser, "browser_read", {})).resolves.toHaveProperty("error", expect.stringContaining("No page is open"));
    });
});

describe("a person pointing at an agent's tab", () => {
    const click = { steps: [{ do: "click", ref: 2 }] };

    it("refuses every call on the tab, and takes them again once they are done", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", click);

        await expect(browser.point("tab-1", true)).resolves.toBe(true);

        expect(driver.personWorked).toHaveBeenCalled();
        await expect(describeCall(browser, "browser_read", {})).resolves.toMatchObject({ error: expect.stringContaining("pointing") });
        await expect(run(browser, ok?.token)).resolves.toMatchObject({ error: expect.stringContaining("pointing") });
        expect(done).toEqual([]);

        await browser.point("tab-1", false);

        await expect(describeCall(browser, "browser_read", {})).resolves.toHaveProperty("ok");
    });

    it("waits for a call under way, which sends no input once it started", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", { steps: [{ do: "click", ref: 2 }, { do: "scroll" }] });
        let release = (): void => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the lib this compiles against has no `withResolvers`
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const settle = driver.afterStep;

        driver.afterStep = async () => {
            await held;

            return undefined;
        };

        const running = run(browser, ok?.token);

        await vi.waitFor(() => expect(done).toEqual(["click Cancel"]));

        let isPointing = false;
        const start = async (): Promise<boolean> => {
            isPointing = await browser.point("tab-1", true);

            return isPointing;
        };
        const pointing = start();

        await Promise.resolve();
        expect(isPointing).toBe(false);

        release();
        await expect(running).resolves.toMatchObject({ error: expect.stringContaining("pointing") });
        await expect(pointing).resolves.toBe(true);
        // The second step never happened.
        expect(done).toEqual(["click Cancel"]);
        driver.afterStep = settle;
    });

    it("stays refused for a newer start when an older one gives up waiting", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", click);
        const settle = driver.afterStep;

        driver.afterStep = async () => await new Promise<undefined>(() => {});
        void run(browser, ok?.token);
        await vi.waitFor(() => expect(done).toEqual(["click Cancel"]));

        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });

        const older = browser.point("tab-1", true);

        await vi.advanceTimersByTimeAsync(5000);
        await browser.point("tab-1", false);

        const newer = browser.point("tab-1", true);

        await vi.advanceTimersByTimeAsync(5000);
        await expect(older).resolves.toBe(false);
        // The newer one still waits, and the tab is still refused.
        await expect(describeCall(browser, "browser_read", {})).resolves.toHaveProperty("error");
        await vi.advanceTimersByTimeAsync(5000);
        await expect(newer).resolves.toBe(false);
        driver.afterStep = settle;
    });

    it("does not start when a call does not end in time", async () => {
        const browser = await opened();
        const { ok } = await describeCall(browser, "browser_act", click);
        const settle = driver.afterStep;

        driver.afterStep = async () => await new Promise<undefined>(() => {});
        void run(browser, ok?.token);
        await vi.waitFor(() => expect(done).toEqual(["click Cancel"]));

        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });

        const pointing = browser.point("tab-1", true);

        await vi.advanceTimersByTimeAsync(10_000);
        await expect(pointing).resolves.toBe(false);
        driver.afterStep = settle;
    });
});
