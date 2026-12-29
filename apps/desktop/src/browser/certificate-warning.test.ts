import { EventEmitter } from "node:events";

import type { WebContents } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { routeCertificates, TabFamily } from "./certificate-warning";
import { Questions } from "./questions";
import { siteAccess } from "./site-access";
import { makeCertificate } from "./test-certificate";

const strict = vi.hoisted(() => {
    return { hosts: new Set<string>() };
});

vi.mock("./session.js", () => {
    return { insistsOnTrust: async (_session: unknown, host: string) => await strict.hosts.has(host) };
});

const URL_1 = "https://localhost:8443/app";
const ADDRESS = "https://localhost:8443";
const FIRST = makeCertificate({ names: ["localhost"] }).cert;
const SECOND = makeCertificate({ names: ["localhost"] }).cert;

const tick = async (): Promise<void> => {
    await new Promise((resolve) => {
        setImmediate(resolve);
    });
};

const createTab = (profile = "person", family = new TabFamily()) => {
    const said: string[] = [];
    const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, loadURL: vi.fn(async () => await undefined), session: { clearAuthCache: vi.fn(async () => await undefined) } });
    const questions = new Questions(() => {});
    const endOthers = vi.fn();
    const { announce, isRefused } = routeCertificates(contents as unknown as WebContents, {
        endOthers,
        family,
        profile,
        questions,
        tell: (text) => {
            said.push(text);
        },
    });

    /** What Electron does with a request to a server with this certificate; `answer` is whatever the handler told it, and when. */
    const meet = async (data: string, { isMainFrame = true, url = URL_1 } = {}): Promise<{ answer: boolean | undefined; wasInside: boolean }> => {
        const event = { preventDefault: vi.fn() };
        const callback = vi.fn();

        contents.emit("certificate-error", event, url, "net::ERR_CERT_AUTHORITY_INVALID", { data }, callback, isMainFrame);

        const wasInside = callback.mock.calls.length > 0;

        await tick();

        return { answer: event.preventDefault.mock.calls.length === 0 ? undefined : (callback.mock.calls[0]?.[0] as boolean | undefined), wasInside };
    };
    const open = async (data: string, { byPage = false, redirect = false, url = URL_1 } = {}): Promise<boolean> => {
        said.length = 0;

        if (!byPage) {
            announce(url);
        }

        contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url });

        if (redirect) {
            contents.emit("will-redirect", { isMainFrame: true });
        }

        const { answer } = await meet(data, { url });

        if (answer !== true) {
            contents.emit("did-fail-load", {}, -202, "ERR_CERT_AUTHORITY_INVALID", url, true);
            await vi.waitFor(() => expect(said.length).toBeGreaterThan(0));
            await tick();
        }

        return answer === true;
    };
    const answer = async (allow: boolean): Promise<void> => {
        questions.answer(questions.current()?.id ?? "", { allow });
        await tick();
    };

    return { announce, answer, contents, endOthers, family, isRefused, meet, open, questions, said };
};

beforeEach(() => {
    strict.hosts.clear();
    siteAccess.forgetProfile("person");
    siteAccess.forgetProfile("agent-a1");
});

describe("a page with a certificate the system does not trust", () => {
    it("is refused and asked about, and opens after the person's yes, for that certificate alone", async () => {
        const tab = createTab();

        siteAccess.allowMedia("person", ADDRESS, { camera: true, microphone: false });
        siteAccess.keepLogin("person", ADDRESS, "R", { password: "p", username: "u" });
        siteAccess.keepLogin("person", `${ADDRESS}0`, "R", { password: "p", username: "u" });

        await expect(tab.open(FIRST)).resolves.toBe(false);
        expect(tab.isRefused()).toBe(true);
        expect(tab.questions.current()).toMatchObject({ kind: "certificate", site: ADDRESS });
        expect(siteAccess.certificateOf("person", ADDRESS)).toBeUndefined();

        await tab.answer(true);
        expect(tab.contents.loadURL).toHaveBeenCalledWith(URL_1);
        // It may be in use in another tab, whose row to stop it is gone.
        expect(tab.endOthers.mock.calls).toEqual([[ADDRESS]]);
        // What the site was given before went to a server that was checked.
        expect(tab.contents.session.clearAuthCache).toHaveBeenCalledOnce();
        expect(siteAccess.mediaOf("person", ADDRESS).camera).toBe(false);
        expect(siteAccess.login("person", ADDRESS, "R")).toBeUndefined();
        expect(siteAccess.login("person", `${ADDRESS}0`, "R")).toBeDefined();

        await expect(tab.open(FIRST)).resolves.toBe(true);
        expect(tab.isRefused()).toBe(false);

        // Another port, another host and another profile were not accepted.
        await expect(tab.meet(FIRST, { url: "https://localhost:8444/" })).resolves.toMatchObject({ answer: undefined });
        await expect(tab.meet(FIRST, { url: "https://127.0.0.1:8443/" })).resolves.toMatchObject({ answer: undefined });
        await expect(createTab("agent-a1").meet(FIRST)).resolves.toMatchObject({ answer: undefined });

        await expect(tab.open(SECOND)).resolves.toBe(false);
        expect(tab.questions.current()).toMatchObject({ problems: [expect.stringContaining("not the certificate you accepted"), expect.any(String)] });
    });

    it("never answers Electron inside its event, which would crash the app", async () => {
        const tab = createTab();

        await tab.open(FIRST);
        await tab.answer(true);

        await expect(tab.meet(FIRST, { isMainFrame: false })).resolves.toEqual({ answer: true, wasInside: false });
        await expect(tab.meet(SECOND, { isMainFrame: false })).resolves.toEqual({ answer: undefined, wasInside: false });
        await expect(tab.meet(FIRST, { isMainFrame: false, url: "wss://localhost:8443/hmr" })).resolves.toEqual({ answer: true, wasInside: false });
    });

    it("stays closed after a no, and after the tab went elsewhere while it was asked", async () => {
        const tab = createTab();

        await tab.open(FIRST);
        await tab.answer(false);
        expect(tab.contents.loadURL).not.toHaveBeenCalled();
        expect(siteAccess.certificateOf("person", ADDRESS)).toBeUndefined();

        await tab.open(FIRST);
        tab.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
        await tab.answer(true);
        expect(siteAccess.certificateOf("person", ADDRESS)).toBeUndefined();
        expect(tab.contents.loadURL).not.toHaveBeenCalled();
    });

    it("ends no other tab for an address that had no camera and no microphone", async () => {
        const tab = createTab();

        await tab.open(FIRST);
        await tab.answer(true);
        expect(tab.endOthers).not.toHaveBeenCalled();
    });

    it("remembers a no: a page that sends a tab there gets no other question, the person does", async () => {
        const tab = createTab();
        const warning = "no page can ask again";

        await tab.open(FIRST, { byPage: true });
        expect(tab.questions.current()).toBeDefined();
        await tab.answer(false);

        // Neither the page's own tabs nor another page's.
        for (const other of [tab, createTab("person", tab.family), createTab()]) {
            // eslint-disable-next-line no-await-in-loop -- one after the other
            await other.open(FIRST, { byPage: true });
            expect(other.questions.current()).toBeUndefined();
            expect(other.said.at(-1)).toContain(warning);
        }

        // Another certificate there is another matter, for a page that was not told no.
        const fresh = createTab();

        await fresh.open(SECOND, { byPage: true });
        expect(fresh.questions.current()).toBeDefined();

        await tab.open(FIRST);
        expect(tab.questions.current()).toBeDefined();
        await tab.answer(true);
        await expect(tab.open(FIRST, { byPage: true })).resolves.toBe(true);
    });

    it("asks no more in any tab of a page after one no, whatever the address, until the person does something there", async () => {
        const tab = createTab();
        const waiting = createTab("person", tab.family);
        const other = { byPage: true, url: "https://localhost:9001/" };

        await waiting.open(FIRST, { byPage: true, url: "https://localhost:9000/" });
        await tab.open(FIRST, { byPage: true });
        await tab.answer(false);
        // The one behind it goes as well.
        expect(waiting.questions.current()).toBeUndefined();

        await tab.open(FIRST, other);
        expect(tab.questions.current()).toBeUndefined();
        await waiting.open(FIRST, other);
        expect(waiting.questions.current()).toBeUndefined();

        const opened = createTab("person", tab.family);

        await opened.open(FIRST, { byPage: true, url: "https://localhost:9002/" });
        expect(opened.questions.current()).toBeUndefined();

        // The person opens another page in one of them.
        tab.announce("https://a.example/");
        tab.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "https://a.example/" });
        await tab.open(FIRST, other);
        expect(tab.questions.current()).toBeDefined();
    });

    it("takes a closed tab and a tab sent on for a no, but not the person's own next address", async () => {
        const tab = createTab();

        await tab.open(FIRST, { byPage: true });
        await tab.open(SECOND, { byPage: true });
        tab.questions.withdraw();
        await tick();
        expect(tab.family.isSilenced).toBe(true);

        const mine = createTab();

        await mine.open(FIRST);
        mine.announce("https://a.example/");
        mine.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "https://a.example/" });
        mine.questions.withdraw();
        await tick();
        expect(mine.family.isSilenced).toBe(false);
    });

    it("takes a navigation for the person's only when the panel announced it, once, to that address, and no page began it", async () => {
        const start = (tab: ReturnType<typeof createTab>, url: string, more: object = {}): void => {
            tab.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url, ...more });
        };
        const isPersons = (tab: ReturnType<typeof createTab>): boolean => !tab.family.isSilenced;
        const silenced = (): ReturnType<typeof createTab> => {
            const tab = createTab();

            tab.family.silence();

            return tab;
        };

        const announced = silenced();

        announced.announce(URL_1);
        start(announced, URL_1);
        expect(isPersons(announced)).toBe(true);
        announced.family.silence();
        start(announced, URL_1);
        expect(isPersons(announced)).toBe(false);

        const elsewhere = silenced();

        elsewhere.announce(URL_1);
        start(elsewhere, "https://localhost:9000/");
        start(elsewhere, URL_1);
        expect(isPersons(elsewhere)).toBe(false);

        const begun = silenced();

        begun.announce(URL_1);
        start(begun, URL_1, { initiator: { url: "https://evil.example/" } });
        expect(isPersons(begun)).toBe(false);
    });

    it("asks nothing for what a page loads, for a redirect, in an agent's tab, and for a site that insists on trust", async () => {
        const person = createTab();

        await person.meet(FIRST, { isMainFrame: false });
        expect(person.isRefused()).toBe(false);

        await person.open(FIRST, { redirect: true });
        expect(person.questions.current()).toBeUndefined();
        expect(person.said.at(-1)).toContain("another page sent this tab there");

        const agent = createTab("agent-a1");

        await agent.open(FIRST);
        expect(agent.questions.current()).toBeUndefined();
        expect(agent.isRefused()).toBe(true);
        expect(agent.said.at(-1)).toContain("an agent cannot use it");

        strict.hosts.add("localhost");

        const other = createTab();

        await other.open(FIRST);
        await vi.waitFor(() => expect(other.said.at(-1)).toContain("asked browsers never to open it"));
        expect(other.questions.current()).toBeUndefined();
    });
});
