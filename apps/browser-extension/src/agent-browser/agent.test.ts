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

vi.mock("@/lib/env", () => {
    return { APP_URL: "https://app.chat.example", LLM_GATEWAY_URL: "", LUNORA_URL: "" };
});

const PAIRING = { deviceId: "d1", secret: "ab".repeat(32) };
const MAIL = "mail.example";

let sites: Map<string, SiteMode>;
/** The hosts the browser itself lets the extension into. */
let permitted: Set<string>;
let address: string | undefined;
let elements: Record<number, PageElement>;
let asked: Question[];
let commands: PageCommand[];
let opened: string[];
let answer: (question: Question) => Answer | Promise<Answer>;
let onStep: (command: PageCommand & { do: "step" }) => PageAnswer;
let calls = 0;
let documents = 0;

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
    goBack: async () => {},
    inPage: async (_page, command) => {
        commands.push(command);

        if (command.do === "read") {
            documents += 1;

            return { document: `doc${String(documents)}`, ok: true, text: '[1] button "Send"', title: "Inbox" };
        }

        if (command.document !== `doc${String(documents)}`) {
            return { ok: false, reason: "stale" };
        }

        return command.do === "look" ? { elements: command.refs.map((ref) => elements[ref] ?? null), ok: true } : onStep(command);
    },
    modeOf: async (host) => (permitted.has(host) ? sites.get(host) : undefined),
    now: () => Date.now(),
    openIn: async (_thread, url) => {
        opened.push(url.href);
        address = url.href;
    },
    pageOf: async (): Promise<AgentPage | { refused: string }> => {
        const url = address === undefined ? undefined : new URL(address);
        const mode = url && (await ports.modeOf(url.hostname));

        return url && mode ? { host: url.hostname, mode, tab: 1, url } : { refused: "not allowed" };
    },
    progress: () => {},
    saveSite: async (host, mode) => {
        sites.set(host, mode);
    },
};

let browser: ReturnType<typeof createAgentBrowser>;

const envelopeOf = (tool: string, input: object, fields: object = {}): string => {
    calls += 1;

    return JSON.stringify({
        callId: `c${String(calls)}`,
        deviceId: "d1",
        expiresAt: Date.now() + 60_000,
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

const send = async (tool: string, input: object, fields: object = {}) => {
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
    permitted = new Set([MAIL, "app.chat.example"]);
    address = undefined;
    elements = { 1: { detail: "", name: "Send", role: "button" } };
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
        expect(asked[0]).toMatchObject({ allowSite: { origin: `https://${MAIL}/*` }, host: MAIL, lines: [`Open https://${MAIL}/ and read the page`] });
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
            1: { detail: "", name: "Send “now”", role: "button" },
            2: { detail: "", name: "To", role: "textbox" },
            3: { detail: "https://bank.example@evil.example/", name: "Bank", role: "link" },
        };

        const result = await send("browser_act", {
            steps: [
                { do: "type", ref: 2, text: "a@example.com" },
                { do: "click", ref: 1 },
                { do: "click", ref: 3 },
            ],
        });

        expect(asked[0]?.lines).toEqual([
            "Type “a@example.com” into the text field “To”",
            'Click the button “Send "now"”',
            "Click the link “Bank”, which leads to https://bank.example@evil.example/ (the site evil.example)",
            "Read the page afterwards",
        ]);
        expect(result).toMatchObject({ decision: "once", status: "completed" });
        expect(commands.filter((command) => command.do === "step")).toHaveLength(3);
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
