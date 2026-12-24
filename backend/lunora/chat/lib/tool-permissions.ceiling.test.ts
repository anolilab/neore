/**
 * Under an organization's `supervised` thread mode ceiling, the built-in that starts a coding agent which approves its own tools always
 * asks: no stored `auto`, time-boxed allow or inherited consent runs it unasked. Under an `auto` ceiling, or none, it resolves as before.
 */
import { describe, expect, it } from "vitest";

import { resolveToolPermission, resolveToolPermissionWithGrant, toolPermissionKey } from "./tool-permissions";
import type { ToolDescriptor } from "./tool-permissions";

const CODING_AGENT: ToolDescriptor = { key: toolPermissionKey("builtin", "delegateToCodingAgent"), source: "builtin" };
const WEB_SEARCH: ToolDescriptor = { key: toolPermissionKey("builtin", "webSearch"), source: "builtin" };
const NOW = 1_000_000;
const GRANTS = { [CODING_AGENT.key]: NOW + 60_000 };

describe("delegateToCodingAgent under the thread mode ceiling", () => {
    it("asks by default, as it always did", () => {
        expect(resolveToolPermission(CODING_AGENT, undefined, { maxThreadMode: "supervised" })).toBe("ask");
        expect(resolveToolPermission(CODING_AGENT, undefined, {})).toBe("ask");
    });

    it("is not lifted to auto by a stored override under a supervised ceiling", () => {
        const overrides = { [CODING_AGENT.key]: "auto" as const };

        expect(resolveToolPermission(CODING_AGENT, overrides, {})).toBe("auto");
        expect(resolveToolPermission(CODING_AGENT, overrides, { maxThreadMode: "auto" })).toBe("auto");
        expect(resolveToolPermission(CODING_AGENT, overrides, { maxThreadMode: "supervised" })).toBe("ask");
    });

    it("is not lifted to auto by a time-boxed allow under a supervised ceiling", () => {
        expect(resolveToolPermissionWithGrant(CODING_AGENT, undefined, { now: NOW, timedGrants: GRANTS })).toMatchObject({
            mode: "auto",
            timedUntil: NOW + 60_000,
        });
        expect(resolveToolPermissionWithGrant(CODING_AGENT, undefined, { maxThreadMode: "auto", now: NOW, timedGrants: GRANTS }).mode).toBe("auto");
        expect(resolveToolPermissionWithGrant(CODING_AGENT, undefined, { maxThreadMode: "supervised", now: NOW, timedGrants: GRANTS })).toStrictEqual({
            mode: "ask",
        });
    });

    it("keeps an override or allow that turns it off, off", () => {
        expect(resolveToolPermission(CODING_AGENT, { [CODING_AGENT.key]: "off" }, { maxThreadMode: "supervised" })).toBe("off");
    });

    it("is not lifted by a parent's inherited consent in a headless run that can pause, which still asks", () => {
        const options = { headless: true, headlessApproved: new Set(["delegateToCodingAgent"]), headlessCanAsk: true } as const;

        expect(resolveToolPermission(CODING_AGENT, undefined, options)).toBe("auto");
        expect(resolveToolPermission(CODING_AGENT, undefined, { ...options, maxThreadMode: "supervised" })).toBe("ask");
    });

    it("leaves every other tool to the thread mode and its own settings", () => {
        const grants = { [WEB_SEARCH.key]: NOW + 60_000 };

        expect(resolveToolPermission(WEB_SEARCH, { [WEB_SEARCH.key]: "auto" }, { maxThreadMode: "supervised", threadMode: "supervised" })).toBe("auto");
        expect(resolveToolPermission(WEB_SEARCH, undefined, { maxThreadMode: "supervised", threadMode: "supervised" })).toBe("ask");
        expect(resolveToolPermission(WEB_SEARCH, undefined, { maxThreadMode: "supervised", now: NOW, threadMode: "supervised", timedGrants: grants })).toBe(
            "auto",
        );
    });
});

describe("a sub-agent chain's headless run under a supervised ceiling", () => {
    const ASK_USER: ToolDescriptor = { key: toolPermissionKey("builtin", "askUser"), source: "builtin" };
    // What `buildAgentTools` passes for a chain an owner's own chat turn started: it pauses for its owner and may ask them a question.
    const chain = { headless: true, headlessCanAsk: true, headlessMayQuestion: true, maxThreadMode: "supervised", unattendedMode: "supervised" } as const;

    it("asks its owner a question, and still asks before it starts a coding agent", () => {
        expect(resolveToolPermission(ASK_USER, undefined, chain)).toBe("ask");
        expect(resolveToolPermission(CODING_AGENT, undefined, chain)).toBe("ask");
    });

    it("never lifts the coding agent to auto, by a stored setting, an allow or a consent its parent was given", () => {
        const lifted = { ...chain, headlessApproved: new Set(["delegateToCodingAgent"]), now: NOW, timedGrants: GRANTS };

        expect(resolveToolPermission(CODING_AGENT, { [CODING_AGENT.key]: "auto" }, lifted)).toBe("ask");
        expect(resolveToolPermission(CODING_AGENT, undefined, { ...lifted, maxThreadMode: undefined })).toBe("auto");
    });

    it("keeps askUser at ask, never auto, whatever the member stored", () => {
        expect(resolveToolPermission(ASK_USER, { [ASK_USER.key]: "auto" }, chain)).toBe("ask");
    });

    it("offers askUser only to a chain its owner reads: without that, it is removed, ceiling or not", () => {
        const unread = { ...chain, headlessMayQuestion: undefined };

        expect(resolveToolPermission(ASK_USER, undefined, unread)).toBe("off");
        expect(resolveToolPermission(ASK_USER, undefined, { ...unread, maxThreadMode: undefined })).toBe("off");
    });

    it("removes both from a run that cannot pause, and holds the lookups that ask under the ceiling", () => {
        const cannotPause = { ...chain, headlessCanAsk: undefined };

        expect(resolveToolPermission(ASK_USER, undefined, cannotPause)).toBe("off");
        expect(resolveToolPermission(CODING_AGENT, undefined, cannotPause)).toBe("off");
        expect(resolveToolPermission(WEB_SEARCH, undefined, chain)).toBe("ask");
        expect(resolveToolPermission(WEB_SEARCH, undefined, { ...chain, maxThreadMode: undefined, unattendedMode: undefined })).toBe("auto");
    });

    it("keeps an off setting off", () => {
        expect(resolveToolPermission(CODING_AGENT, { [CODING_AGENT.key]: "off" }, chain)).toBe("off");
        expect(resolveToolPermission(ASK_USER, { [ASK_USER.key]: "off" }, chain)).toBe("off");
    });
});
