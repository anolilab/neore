import { EventEmitter } from "node:events";

import type { WebContents } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { routeCertificates } from "./certificate-warning";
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

const createTab = (profile = "person") => {
    const said: string[] = [];
    const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, loadURL: vi.fn(async () => await undefined), session: { clearAuthCache: vi.fn(async () => await undefined) } });
    const questions = new Questions(() => {});
    const isRefused = routeCertificates(contents as unknown as WebContents, profile, questions, (text) => {
        said.push(text);
    });

    /** What Electron does with a request to a server with this certificate; `answer` is whatever the handler told it, and when. */
    const meet = async (data: string, { isMainFrame = true, url = URL_1 } = {}): Promise<{ answer: boolean | undefined; wasInside: boolean }> => {
        const event = { preventDefault: vi.fn() };
        const callback = vi.fn();

        contents.emit("certificate-error", event, url, "net::ERR_CERT_AUTHORITY_INVALID", { data }, callback, isMainFrame);

        const wasInside = callback.mock.calls.length > 0;

        await new Promise((resolve) => {
            setImmediate(resolve);
        });

        return { answer: event.preventDefault.mock.calls.length === 0 ? undefined : (callback.mock.calls[0]?.[0] as boolean | undefined), wasInside };
    };
    const open = async (data: string, { redirect = false, url = URL_1 } = {}): Promise<boolean> => {
        contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });

        if (redirect) {
            contents.emit("will-redirect", { isMainFrame: true });
        }

        const { answer } = await meet(data, { url });

        if (answer !== true) {
            contents.emit("did-fail-load", {}, -202, "ERR_CERT_AUTHORITY_INVALID", url, true);
            await vi.waitFor(() => expect(said.length).toBeGreaterThan(0));
            await Promise.resolve();
            await Promise.resolve();
        }

        return answer === true;
    };
    const answer = async (allow: boolean): Promise<void> => {
        questions.answer(questions.current()?.id ?? "", { allow });
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
    };

    return { answer, contents, isRefused, meet, open, questions, said };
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
