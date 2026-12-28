import { describe, expect, it } from "vitest";

import type { SignInAgentView, SignInAttemptView } from "./agent-sign-in";
import { agentSignInEndReason, agentSignInRefusalCode, safeSignInLink, signInAgentRow, signInAvailability, signInRunningElsewhere } from "./agent-sign-in";

const DEVICE = { id: "device", kind: "agent", name: "Device code", remote: true } as const;
const BROWSER = { id: "browser", kind: "agent", name: "Browser", remote: false } as const;
const TERMINAL = { id: "login", kind: "terminal", name: "Login command", remote: false } as const;

const agent = (fields: Partial<SignInAgentView> = {}): SignInAgentView => {
    return { agentKey: "a1", canSignOut: true, methods: [DEVICE, BROWSER, TERMINAL], state: "signed_out", ...fields };
};

describe(signInAvailability, () => {
    it("says nothing until the computer has answered", () => {
        expect(signInAvailability(undefined)).toBeUndefined();
        expect(signInAvailability(null)).toBeUndefined();
    });

    it("asks for an update before it looks at the computer's own switch", () => {
        expect(signInAvailability({ remoteAllowed: true, updateRequired: true })).toBe("update");
    });

    it("is available only when the computer said its switch is on", () => {
        expect(signInAvailability({ remoteAllowed: true, updateRequired: false })).toBe("available");
        expect(signInAvailability({ remoteAllowed: false, updateRequired: false })).toBe("no_switch");
        expect(signInAvailability({ updateRequired: false })).toBe("no_switch");
    });
});

describe(safeSignInLink, () => {
    it("gives the host and the address of a plain https link", () => {
        expect(safeSignInLink("https://login.example.com/device?x=1")).toEqual({ host: "login.example.com", href: "https://login.example.com/device?x=1" });
    });

    it("refuses every other scheme, a login in the address, and text that is no address", () => {
        expect(safeSignInLink("http://login.example.com")).toBeUndefined();
        // eslint-disable-next-line no-script-url -- the scheme the function must refuse
        expect(safeSignInLink("javascript:alert(1)")).toBeUndefined();
        expect(safeSignInLink("myapp://login")).toBeUndefined();
        expect(safeSignInLink(["https://name", "word@login.example.com"].join(":"))).toBeUndefined();
        expect(safeSignInLink("https://user@login.example.com")).toBeUndefined();
        expect(safeSignInLink("not a link")).toBeUndefined();
    });
});

describe("the fixed words", () => {
    it("knows a refusal code only by its own spelling, from an error of any shape", () => {
        expect(agentSignInRefusalCode({ data: { code: "SIGN_IN_OFF" } })).toBe("SIGN_IN_OFF");
        expect(agentSignInRefusalCode({ data: { code: "toString" } })).toBeUndefined();
        expect(agentSignInRefusalCode({ data: { code: 7 } })).toBeUndefined();
        expect(agentSignInRefusalCode(new Error("network"))).toBeUndefined();
        expect(agentSignInRefusalCode(null)).toBeUndefined();
        expect(agentSignInRefusalCode("SIGN_IN_OFF")).toBeUndefined();
    });

    it("knows an end reason only by its own spelling", () => {
        expect(agentSignInEndReason("timed_out")).toBe("timed_out");
        expect(agentSignInEndReason("constructor")).toBeUndefined();
        expect(agentSignInEndReason("something new")).toBeUndefined();
        expect(agentSignInEndReason(undefined)).toBeUndefined();
    });
});

describe(signInAgentRow, () => {
    it("offers Check and the methods another device may start, and says the rest is finished on the computer", () => {
        const row = signInAgentRow(agent(), undefined);

        expect(row.showCheck).toBe(true);
        expect(row.signInMethods).toEqual([DEVICE]);
        expect(row.finishOnComputer).toBe(true);
        expect(row.showSignOut).toBe(false);
        expect(row.pending).toBeUndefined();
    });

    it("says to finish on the computer when only a terminal login is known", () => {
        const row = signInAgentRow(agent({ methods: [TERMINAL] }), undefined);

        expect(row.signInMethods).toEqual([]);
        expect(row.finishOnComputer).toBe(true);
    });

    it("does not say it when every method can start here", () => {
        expect(signInAgentRow(agent({ methods: [DEVICE] }), undefined).finishOnComputer).toBe(false);
    });

    it("offers Sign out, and no sign-in, to a signed-in agent that can sign out", () => {
        const row = signInAgentRow(agent({ state: "signed_in" }), undefined);

        expect(row.signInMethods).toEqual([]);
        expect(row.showSignOut).toBe(true);
        expect(row.finishOnComputer).toBe(false);
        expect(signInAgentRow(agent({ canSignOut: false, state: "signed_in" }), undefined).showSignOut).toBe(false);
    });

    it("offers a sign-in for an unknown state too", () => {
        expect(signInAgentRow(agent({ state: "unknown" }), undefined).signInMethods).toEqual([DEVICE]);
        expect(signInAgentRow(agent({ state: undefined }), undefined).signInMethods).toEqual([DEVICE]);
    });

    it("shows a waiting attempt's link and words and hides every other button", () => {
        const attempt: SignInAttemptView = { link: "https://login.example.com/device", message: "Your words 1234", state: "waiting" };
        const row = signInAgentRow(agent(), attempt);

        expect(row.pending).toEqual({
            link: { host: "login.example.com", href: "https://login.example.com/device" },
            message: "Your words 1234",
            state: "waiting",
        });
        expect(row.showCheck).toBe(false);
        expect(row.signInMethods).toEqual([]);
        expect(row.showSignOut).toBe(false);
        expect(row.finishOnComputer).toBe(false);
    });

    it("shows no link that is not a plain https address, and keeps the words", () => {
        const row = signInAgentRow(agent(), { link: "http://login.example.com", message: "words", state: "waiting" });

        expect(row.pending).toEqual({ link: undefined, message: "words", state: "waiting" });
    });

    it("carries no link or words of an attempt that is only starting", () => {
        const row = signInAgentRow(agent(), { link: "https://login.example.com", message: "words", state: "starting" });

        expect(row.pending).toEqual({ link: undefined, message: undefined, state: "starting" });
    });

    it("carries why a failed or cancelled attempt ended, and nothing for one that signed in", () => {
        expect(signInAgentRow(agent(), { error: "timed_out", state: "failed" }).ended).toEqual({ reason: "timed_out" });
        expect(signInAgentRow(agent(), { error: "cancelled", state: "cancelled" }).ended).toEqual({ reason: "cancelled" });
        expect(signInAgentRow(agent(), { state: "signed_in" }).ended).toBeUndefined();
        expect(signInAgentRow(agent(), { error: "timed_out", state: "failed" }).showCheck).toBe(true);
    });

    it("in a chat offers the sign-in whatever the stored state says, and never Sign out", () => {
        const row = signInAgentRow(agent({ state: "signed_in" }), undefined, { inChat: true });

        expect(row.signInMethods).toEqual([DEVICE]);
        expect(row.showSignOut).toBe(false);
    });

    it("hints that an offline computer cannot be asked, and that an unchecked agent needs a Check first", () => {
        expect(signInAgentRow(agent(), undefined, { online: false }).hint).toBe("offline");
        expect(signInAgentRow(agent({ methods: [] }), undefined).hint).toBe("unchecked");
        expect(signInAgentRow(agent({ methods: [] }), undefined, { online: false }).hint).toBe("offline");
        expect(signInAgentRow(agent({ checkedAt: 5, methods: [] }), undefined).hint).toBeUndefined();
        expect(signInAgentRow(agent({ methods: [], state: "signed_in" }), undefined).hint).toBeUndefined();
        expect(signInAgentRow(agent({ methods: [], state: "signed_in" }), undefined, { inChat: true }).hint).toBe("unchecked");
    });

    it("hints that another sign-in is running only where a sign-in button would have been", () => {
        expect(signInAgentRow(agent(), undefined, { otherRunning: true }).hint).toBe("other_running");
        expect(signInAgentRow(agent({ methods: [TERMINAL] }), undefined, { otherRunning: true }).hint).toBeUndefined();
        expect(signInAgentRow(agent({ state: "signed_in" }), undefined, { otherRunning: true }).hint).toBeUndefined();
    });

    it("has no hint while its own sign-in runs", () => {
        expect(signInAgentRow(agent(), { state: "waiting" }, { online: false, otherRunning: true }).hint).toBeUndefined();
    });
});

describe(signInRunningElsewhere, () => {
    const attempts = [
        { agentKey: "a2", deadline: 2000, state: "waiting" },
        { agentKey: "a3", deadline: 500, state: "starting" },
        { agentKey: "a4", deadline: 5000, state: "failed" },
    ];

    it("is true for another agent's live attempt, never for the agent's own, an ended one or one past its deadline", () => {
        expect(signInRunningElsewhere(attempts, "a1", 1000)).toBe(true);
        expect(signInRunningElsewhere(attempts, "a2", 1000)).toBe(false);
        expect(signInRunningElsewhere(attempts, "a1", 3000)).toBe(false);
    });
});
