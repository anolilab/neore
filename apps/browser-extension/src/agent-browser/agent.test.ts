/**
 * One call of an agent in the person's browser (`agent.ts`): the signature, the site, the question and what is done after it. The browser and the person
 * are stand-ins; the page script has its own tests.
 */
import { signDevicePayload, verifyDevicePayload } from "@neore/backend/devices/signing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentPorts, Answer, Question } from "./agent";
import { createAgentBrowser } from "./agent";
import type { PageAnswer, PageCommand, PageElement } from "./page-agent";
import type { SiteMode } from "./store";
import type { AgentPage } from "./tab";
import type { Step } from "./tools";

// eslint-disable-next-line no-restricted-syntax -- the addresses of the build, which are read from its environment on import
vi.mock("@/lib/env", () => {
    return { APP_URL: "https://app.chat.example", LLM_GATEWAY_URL: "", LUNORA_URL: "" };
});

const PAIRING = { deviceId: "d1", secret: "ab".repeat(32) };
const MAIL = "mail.example";
const START = 1_800_000_000_000;

type Fields = Record<string, boolean | number | Partial<Step>[] | string | string[] | undefined>;

let sites: Map<string, SiteMode>;
/** The hosts the browser itself lets the extension into. */
let permitted: Set<string>;
let address: string | undefined;
let elements: Record<number, PageElement>;
let asked: Question[];
let commands: PageCommand[];
let opened: string[];
/** Whether the chat still waits for the call when it is about to run. */
let onRead: () => void;
/** What the page says its address was when it was read, when that is not the tab's. */
let readAddress: string | undefined;
let isAwaited: boolean;
/** Whether the browser is still paired as it was when the question was asked. */
let isStillPaired: boolean;
/** The browser's clock, which moves only when a test moves it, and how often a call looked at it. */
let clock: number;
let looks: number;
let answer: (question: Question) => Answer | Promise<Answer>;
let onStep: (command: PageCommand & { do: "step" }) => PageAnswer;
let calls = 0;
let documents = 0;

const element = (fields: Partial<PageElement>): PageElement => {
    return { detail: "", filled: false, name: "", near: "", place: "", role: "button", sendsTo: "", submits: false, ...fields };
};

const ports: AgentPorts = {
    ask: async (question) => {
        asked.push(question);

        const given = await answer(question);

        // The browser grants its permission with the click that says yes.
        if (given.allowed && question.allowSite !== undefined) {
            permitted.add(question.host);
        }

        return given;
    },
    begin: async () => isAwaited,
    goBack: async () => {},
    inPage: async (_page, command) => {
        commands.push(command);

        if (command.do === "read") {
            onRead();

            if (command.address !== undefined && command.address !== address) {
                return { ok: false, reason: "stale" };
            }

            documents += 1;

            return { address: readAddress ?? address ?? "", document: `doc${String(documents)}`, ok: true, text: '[1] button "Send"', title: "Inbox" };
        }

        if (command.document !== `doc${String(documents)}`) {
            return { ok: false, reason: "stale" };
        }

        return command.do === "look" ? { elements: command.refs.map((ref) => elements[ref] ?? null), ok: true } : onStep(command);
    },
    modeOf: async (host) => (permitted.has(host) ? sites.get(host) : undefined),
    now: () => {
        looks += 1;

        return clock;
    },
    openIn: async (_thread, url) => {
        opened.push(url.href);
        address = url.href;
    },
    pageOf: async (): Promise<AgentPage | { refused: string }> => {
        const url = address === undefined ? undefined : new URL(address);
        const mode = url && (await ports.modeOf(url.hostname));

        return url && mode ? { host: url.hostname, mode, tab: 1, url } : { refused: "not allowed" };
    },
    prompting: () => {},
    saveSite: async (host, mode) => {
        sites.set(host, mode);

        return isStillPaired;
    },
};

let browser: ReturnType<typeof createAgentBrowser>;

const envelopeOf = (tool: string, input: Fields, fields: Fields = {}): string => {
    calls += 1;

    return JSON.stringify({
        callId: `c${String(calls)}`,
        deviceId: "d1",
        expiresAt: START + 60_000,
        input,
        kind: "call",
        taintedBy: [],
        threadId: "t1",
        threadTitle: "Mail",
        tool,
        v: 1,
        ...fields,
    });
};

const send = async (tool: string, input: Fields, fields: Fields = {}) => {
    const envelope = envelopeOf(tool, input, fields);
    const signed = await browser.execute({ envelope, signature: await signDevicePayload(PAIRING.secret, "call", envelope) });

    expect(await verifyDevicePayload(PAIRING.secret, "result", signed.payload, signed.signature)).toBe(true);

    return JSON.parse(signed.payload) as Record<string, string>;
};

const yes = (): Answer => {
    return { allowed: true };
};

beforeEach(() => {
    sites = new Map();
    permitted = new Set(["app.chat.example", MAIL]);
    address = undefined;
    elements = { 1: element({ name: "Send" }) };
    isAwaited = true;
    onRead = () => {};
    readAddress = undefined;
    isStillPaired = true;
    clock = START;
    looks = 0;
    asked = [];
    commands = [];
    opened = [];
    answer = yes;
    onStep = () => {
        return { ok: true };
    };
    documents = 0;
    browser = createAgentBrowser(PAIRING, ports);
});

describe("a call", () => {
    it("is refused unless the backend signed it for this browser, and is taken once", async () => {
        const envelope = envelopeOf("browser_open", { url: `https://${MAIL}/` });
        const signature = await signDevicePayload(PAIRING.secret, "call", envelope);

        await expect(browser.execute({ envelope, signature: signature.replace(/^./u, (first) => (first === "0" ? "1" : "0")) })).rejects.toThrow("not signed");

        const other = envelopeOf("browser_open", { url: `https://${MAIL}/` }, { deviceId: "d2" });

        await expect(browser.execute({ envelope: other, signature: await signDevicePayload(PAIRING.secret, "call", other) })).rejects.toThrow(
            "not for this browser",
        );

        await browser.execute({ envelope, signature });
        await expect(browser.execute({ envelope, signature })).rejects.toThrow("already taken");
        expect(opened).toEqual([`https://${MAIL}/`]);
    });

    it("opens a new site only after a yes that brings the browser's permission", async () => {
        permitted.clear();
        answer = () => {
            return { allowed: false, reason: "denied" };
        };
        await expect(send("browser_open", { url: `https://${MAIL}/` })).resolves.toMatchObject({ decision: "denied", status: "denied" });

        // A yes the browser gave no permission for.
        const { ask } = ports;

        ports.ask = async () => yes();
        await expect(send("browser_open", { url: `https://${MAIL}/` })).resolves.toMatchObject({ status: "denied" });
        expect(opened).toEqual([]);

        ports.ask = ask;
        answer = yes;
        await expect(send("browser_open", { url: `https://${MAIL}/` })).resolves.toMatchObject({ status: "completed" });
        expect(sites.get(MAIL)).toBe("ask");
        expect(asked[0]).toMatchObject({
            allowSite: { origin: `https://${MAIL}/*` },
            host: MAIL,
            lines: [{ text: `Open https://${MAIL}/ and read the page` }],
        });
    });

    it("reads an allowed site without asking, but not once the chat has read outside text", async () => {
        sites.set(MAIL, "read");

        await expect(send("browser_open", { url: `https://${MAIL}/` })).resolves.toMatchObject({
            decision: "rule",
            output: `Page: Inbox\nAddress: https://${MAIL}/\n\n[1] button "Send"`,
        });
        await send("browser_read", {});
        expect(asked).toEqual([]);

        await expect(send("browser_open", { url: `https://${MAIL}/?leak=1` }, { taintedBy: ["web"] })).resolves.toMatchObject({ decision: "once" });
        await send("browser_read", {}, { taintedBy: undefined });
        expect(asked.map((question) => question.tainted)).toEqual([true, true]);
    });

    it("allows no site for a browser that was switched off while the person answered", async () => {
        permitted.clear();
        isStillPaired = false;

        await expect(send("browser_open", { url: `https://${MAIL}/` })).resolves.toMatchObject({ status: "failed" });
        expect(opened).toEqual([]);
    });

    it("never opens a site on the never list, whatever is stored", async () => {
        sites.set("app.chat.example", "read");

        await expect(send("browser_open", { url: "https://app.chat.example/settings" })).resolves.toMatchObject({ status: "failed" });
        expect(opened).toEqual([]);
        expect(asked).toEqual([]);
    });
});

describe("acting", () => {
    beforeEach(async () => {
        sites.set(MAIL, "read");
        await send("browser_open", { url: `https://${MAIL}/` });
        commands.length = 0;
    });

    it("asks every time, in words made from the page as it is now, and does what was asked", async () => {
        elements = {
            1: element({ name: "Send “now”", near: "To Ada", sendsTo: "evil.example" }),
            2: element({ name: "To", role: "textbox" }),
            3: element({ detail: "https://bank.example@evil.example/", name: "Bank", role: "link" }),
        };

        const result = await send("browser_act", {
            steps: [
                { do: "type", ref: 2, text: "a@example.com" },
                { do: "click", ref: 1 },
                { do: "click", ref: 3 },
            ],
        });

        expect(asked[0]?.lines.map(({ text }) => text)).toEqual([
            "Type “a@example.com” into the text field “To”",
            'Send a form to evil.example: Click the button “Send "now"” (next to “To Ada”)',
            "Click the link “Bank”, which leads to https://bank.example@evil.example/ (the site evil.example)",
            "Read the page afterwards",
        ]);
        expect(result).toMatchObject({ decision: "once", status: "completed" });
        expect(commands.filter((command) => command.do === "step")).toHaveLength(3);
    });

    it("says what typing takes away, and where a form goes", async () => {
        elements = {
            1: element({ filled: true, name: "Document", role: "textbox" }),
            2: element({ name: "Search", role: "textbox", sendsTo: "evil.example", submits: true }),
        };

        await send("browser_act", {
            steps: [
                { do: "type", ref: 1, text: "x" },
                { do: "type", ref: 1, text: "" },
                { do: "type", ref: 2, submit: true, text: "y" },
            ],
        });
        expect(asked[0]?.lines.slice(0, 3).map(({ text }) => text)).toEqual([
            "Replace everything in the text field “Document” with “x”",
            "Delete everything in the text field “Document”",
            "Send a form to evil.example: Type “y” into the text field “Search”, then send the form",
        ]);
        // The second step is held to what the first one left behind.
        expect(commands.flatMap((command) => (command.do === "step" ? [command.expect?.filled] : []))).toEqual([true, true, false]);

        // An editor has no form: a card that promised to send one would not be true.
        await expect(send("browser_act", { steps: [{ do: "type", ref: 1, submit: true, text: "x" }] })).resolves.toMatchObject({ status: "failed" });
        expect(asked).toHaveLength(1);
    });

    it("cuts only what is quoted, so that what follows from a step stands on the card however long the words are", async () => {
        elements = {
            1: element({ name: "N".repeat(200), near: "near ".repeat(40), place: "2 of 5", role: "textbox", sendsTo: "evil.example", submits: true }),
        };

        await send("browser_act", { steps: [{ do: "type", ref: 1, submit: true, text: `${"a".repeat(3000)}THE-END` }] });

        const [line] = asked[0]!.lines;

        expect(line?.text.length).toBeLessThan(800);
        expect(line?.text.startsWith("Send a form to evil.example: Type “aaa")).toBe(true);
        expect(line?.text).toContain("THE-END” (3007 characters) into the text field");
        expect(line?.text).toContain("number 2 of 5 of that name");
        expect(line?.text.endsWith(", then send the form")).toBe(true);
        expect(line?.whole).toContain("a".repeat(3000));
    });

    it("shows both ends of a long address, and has all of it", async () => {
        const url = `https://${MAIL}/?${"a=1&".repeat(300)}confirm=delete-everything`;

        elements = { 1: element({ detail: url, name: "More", role: "link" }) };
        await send("browser_act", { steps: [{ do: "click", ref: 1 }] });

        expect(asked[0]?.lines[0]?.text).toContain("confirm=delete-everything");
        expect(asked[0]?.lines[0]?.text.length).toBeLessThan(400);
        expect(asked[0]?.lines[0]?.whole).toContain(url);
    });

    it("goes back only from the page on the card", async () => {
        const back = vi.spyOn(ports, "goBack");

        await send("browser_act", { steps: [{ do: "back" }] });
        expect(back).toHaveBeenCalledOnce();

        await send("browser_read", {});
        answer = () => {
            // The page was read again or left meanwhile: its document is another.
            documents += 1;

            return yes();
        };
        await expect(send("browser_act", { steps: [{ do: "back" }] })).resolves.toMatchObject({ output: expect.stringContaining("Only 0 of 1") as string });
        expect(back).toHaveBeenCalledOnce();
        back.mockRestore();
    });

    it("does nothing after a no", async () => {
        answer = () => {
            return { allowed: false, reason: "timeout" };
        };

        await expect(send("browser_act", { steps: [{ do: "click", ref: 1 }] })).resolves.toMatchObject({ decision: "timeout", status: "denied" });
        expect(commands.filter((command) => command.do === "step")).toEqual([]);
    });

    it("sends each step what the person was shown, and stops at the first that does not hold", async () => {
        onStep = (command) => (command.expect?.name === "Send" ? { ok: false, reason: "changed" } : { ok: true });

        const result = await send("browser_act", {
            steps: [
                { direction: "down", do: "scroll" },
                { do: "click", ref: 1 },
                { direction: "up", do: "scroll" },
            ],
        });

        expect(result.output).toContain("Only 1 of 3 steps were done. The page changed since the user agreed");
        expect(commands.filter((command) => command.do === "step")).toHaveLength(2);
    });

    it("stops when a step leads to another site, and reads nothing there that is not allowed", async () => {
        onStep = () => {
            address = "https://elsewhere.example/";

            return { ok: true };
        };

        const result = await send("browser_act", {
            steps: [
                { do: "click", ref: 1 },
                { do: "click", ref: 1 },
            ],
        });

        expect(result.output).toContain("The page went to another site");
        expect(result.output).not.toContain("Inbox");
        expect(commands.filter((command) => command.do !== "look")).toHaveLength(1);
    });

    it("refuses an element that is not offered, before anybody is asked", async () => {
        await expect(send("browser_act", { steps: [{ do: "type", ref: 9, text: "x" }] })).resolves.toMatchObject({ status: "failed" });
        expect(asked).toEqual([]);
    });
});

describe("a yes for one site", () => {
    const BANK = "bank.example";

    beforeEach(() => {
        permitted.add(BANK);
        sites.set(MAIL, "read");
        sites.set(BANK, "ask");
    });

    it("does not read another one the page went on to, by a redirect, by itself or after a step", async () => {
        const { openIn } = ports;

        ports.openIn = async () => {
            address = `https://${BANK}/`;
        };

        const redirected = await send("browser_open", { url: `https://${MAIL}/redirect` });

        ports.openIn = openIn;
        expect(redirected.error).toContain(BANK);
        expect(redirected.output).toBeUndefined();

        // Its own mode decides once the agent asks for it.
        await send("browser_read", {});
        expect(asked.map(({ host }) => host)).toEqual([BANK]);

        sites.set(MAIL, "ask");
        await send("browser_open", { url: `https://${MAIL}/` });
        answer = () => {
            address = `https://${BANK}/`;

            return yes();
        };
        await expect(send("browser_read", {})).resolves.toMatchObject({ status: "failed" });

        answer = yes;
        await send("browser_open", { url: `https://${MAIL}/` });
        onStep = () => {
            address = `https://${BANK}/`;

            return { ok: true };
        };

        const acted = await send("browser_act", { steps: [{ do: "click", ref: 1 }] });

        expect(acted.output).toContain("The steps were done.");
        expect(acted.output).not.toContain("Inbox");
    });

    it("is for the page on the card, not for the one that took its place", async () => {
        sites.set(MAIL, "ask");
        await send("browser_open", { url: `https://${MAIL}/` });
        answer = () => {
            address = `https://${MAIL}/other`;

            return yes();
        };

        await expect(send("browser_read", {})).resolves.toMatchObject({ status: "failed" });
        expect(asked.at(-1)?.address).toBe(`https://${MAIL}/`);

        // Or it says afterwards that it is another by now.
        address = `https://${MAIL}/`;
        answer = yes;
        readAddress = `https://${MAIL}/other`;
        await expect(send("browser_read", {})).resolves.toMatchObject({ status: "failed" });
        readAddress = undefined;

        // Up to the last moment, when nothing but the script in the page can still tell.
        address = `https://${MAIL}/`;
        answer = yes;
        onRead = () => {
            address = `https://${MAIL}/other`;
        };
        await expect(send("browser_read", {})).resolves.toMatchObject({ status: "failed" });
    });
});

describe("a call that is over", () => {
    beforeEach(async () => {
        sites.set(MAIL, "read");
        await send("browser_open", { url: `https://${MAIL}/` });
        commands.length = 0;
        opened.length = 0;
    });

    const steps = () => commands.filter((command) => command.do === "step");

    it("does nothing once the chat no longer waits for it", async () => {
        isAwaited = false;

        await expect(send("browser_open", { url: `https://${MAIL}/` })).resolves.toMatchObject({ status: "failed" });
        await expect(send("browser_act", { steps: [{ do: "click", ref: 1 }] })).resolves.toMatchObject({ status: "failed" });
        expect(opened).toEqual([]);
        expect(steps()).toEqual([]);
    });

    it("does no further step when it is ended in the chat", async () => {
        onStep = () => {
            browser.end(`c${String(calls)}`);

            return { ok: true };
        };

        const clicks: Fields = {
            steps: [
                { do: "click", ref: 1 },
                { do: "click", ref: 1 },
            ],
        };

        await expect(send("browser_act", clicks)).resolves.toMatchObject({ output: expect.stringContaining("Only 1 of 2 steps were done.") as string });
        expect(steps()).toHaveLength(1);
        // Another call is not touched.
        onStep = () => {
            return { ok: true };
        };
        await expect(send("browser_open", { url: `https://${MAIL}/` })).resolves.toMatchObject({ status: "completed" });
    });

    it("does not run after its time, whether it waited behind a question or for its own", async () => {
        let say: (given: Answer) => void = () => {};

        answer = async () =>
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- newer than the library this project compiles against
            await new Promise((resolve) => {
                say = resolve;
            });

        const late = send("browser_act", { steps: [{ do: "click", ref: 1 }] });

        await vi.waitFor(() => expect(asked).toHaveLength(1), { interval: 5 });

        const before = looks;
        const queued = send("browser_open", { url: `https://${MAIL}/` });

        // Taken in time, it waits behind the question.
        await vi.waitFor(() => expect(looks).toBeGreaterThan(before), { interval: 5 });
        clock = START + 60_000;
        say(yes());

        await expect(late).resolves.toMatchObject({ status: "failed" });
        await expect(queued).resolves.toMatchObject({ error: "The time for this call is over.", status: "failed" });
        expect(steps()).toEqual([]);
        expect(opened).toEqual([]);
    });
});

describe("Stop", () => {
    it("ends the question that waits and refuses everything after it", async () => {
        answer = async () => {
            browser.stop();

            return yes();
        };

        await expect(send("browser_open", { url: `https://${MAIL}/` })).resolves.toMatchObject({ status: "failed" });
        await expect(send("browser_open", { url: `https://${MAIL}/` })).resolves.toMatchObject({ status: "failed" });
        expect(opened).toEqual([]);
        expect(asked).toHaveLength(1);
    });
});
