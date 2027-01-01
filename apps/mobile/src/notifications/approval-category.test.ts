/**
 * The approval category the phone registers: its identifier, and the approve and deny actions an alert carries.
 */
import { describe, expect, it } from "vitest";

import { hostPermissionText } from "@/chat/host-permissions/text";

import { approvalActionsFor, hostPermissionActionsFor, registerApprovalActionsWith } from "./approval-category";
import {
    APPROVE_ACTION,
    DENY_ACTION,
    HOST_PERMISSION_CATEGORY,
    HOST_PERMISSION_DENY_ONLY_CATEGORY,
    TOOL_APPROVAL_CATEGORY,
    TOOL_DENY_ONLY_CATEGORY,
} from "./approval-response";

describe("registerApprovalActionsWith", () => {
    it("registers the tool approval category with approve and deny, each needing the device unlocked and opening the app", async () => {
        const calls: { actions: unknown; identifier: string }[] = [];

        await registerApprovalActionsWith(async (identifier, actions) => {
            calls.push({ actions, identifier });
        });

        expect(calls).toHaveLength(4);
        expect(calls[0]?.identifier).toBe(TOOL_APPROVAL_CATEGORY);
        expect(calls[0]?.actions).toStrictEqual([
            { buttonTitle: "Approve", identifier: APPROVE_ACTION, options: { isAuthenticationRequired: true, opensAppToForeground: true } },
            {
                buttonTitle: "Deny",
                identifier: DENY_ACTION,
                options: { isAuthenticationRequired: true, isDestructive: true, opensAppToForeground: true },
            },
        ]);
    });

    it("registers a deny-only category, with no approve action, for an approval only read in the chat", async () => {
        const calls: { actions: { identifier: string }[]; identifier: string }[] = [];

        await registerApprovalActionsWith(async (identifier, actions) => {
            calls.push({ actions, identifier });
        });

        expect(calls[1]?.identifier).toBe(TOOL_DENY_ONLY_CATEGORY);
        expect(calls[1]?.actions.map((action) => action.identifier)).toStrictEqual([DENY_ACTION]);
    });

    it("registers the host permission categories apart from the cloud approval's, approve and deny and deny alone", async () => {
        const calls: { actions: { identifier: string }[]; identifier: string }[] = [];

        await registerApprovalActionsWith(async (identifier, actions) => {
            calls.push({ actions, identifier });
        });

        expect(calls.map((call) => call.identifier)).toStrictEqual([
            TOOL_APPROVAL_CATEGORY,
            TOOL_DENY_ONLY_CATEGORY,
            HOST_PERMISSION_CATEGORY,
            HOST_PERMISSION_DENY_ONLY_CATEGORY,
        ]);
        expect(calls[2]?.actions.map((action) => action.identifier)).toStrictEqual([DENY_ACTION, APPROVE_ACTION]);
        expect(calls[3]?.actions.map((action) => action.identifier)).toStrictEqual([DENY_ACTION]);
        expect(new Set(calls.map((call) => call.identifier)).size).toBe(4);
    });

    it("titles a host permission's actions Decline and Allow once, and leaves a tool approval's as Approve and Deny", async () => {
        const titles = new Map<string, string[]>();

        await registerApprovalActionsWith(async (identifier, actions) => {
            titles.set(
                identifier,
                actions.map((action) => action.buttonTitle),
            );
        }, "en-US");

        expect(Object.fromEntries(titles)).toStrictEqual({
            [HOST_PERMISSION_CATEGORY]: ["Decline", "Allow once"],
            [HOST_PERMISSION_DENY_ONLY_CATEGORY]: ["Decline"],
            [TOOL_APPROVAL_CATEGORY]: ["Approve", "Deny"],
            [TOOL_DENY_ONLY_CATEGORY]: ["Deny"],
        });
    });

    it("lets a failed registration reach the caller, so the setup can retry", async () => {
        await expect(
            registerApprovalActionsWith(async () => {
                throw new Error("device refused");
            }),
        ).rejects.toThrow("device refused");
    });
});

describe("approvalActionsFor", () => {
    it("titles the actions in the phone's language, by its base language", () => {
        expect(approvalActionsFor("de-DE").map((action) => action.buttonTitle)).toStrictEqual(["Genehmigen", "Ablehnen"]);
        expect(approvalActionsFor("fr_CA").map((action) => action.buttonTitle)).toStrictEqual(["Approuver", "Refuser"]);
    });

    it("gives Traditional Chinese for a Traditional script or region, and Simplified for the rest of Chinese", () => {
        expect(approvalActionsFor("zh-Hant-TW").map((action) => action.buttonTitle)).toStrictEqual(["批准", "拒絕"]);
        expect(approvalActionsFor("zh-Hant").map((action) => action.buttonTitle)).toStrictEqual(["批准", "拒絕"]);
        expect(approvalActionsFor("zh-HK").map((action) => action.buttonTitle)).toStrictEqual(["批准", "拒絕"]);
        expect(approvalActionsFor("zh-CN").map((action) => action.buttonTitle)).toStrictEqual(["批准", "拒绝"]);
    });

    it("falls back to English for an unknown or missing language, and for one that only names a prototype property", () => {
        expect(approvalActionsFor(undefined).map((action) => action.buttonTitle)).toStrictEqual(["Approve", "Deny"]);
        expect(approvalActionsFor("xx").map((action) => action.buttonTitle)).toStrictEqual(["Approve", "Deny"]);
        expect(approvalActionsFor("constructor").map((action) => action.buttonTitle)).toStrictEqual(["Approve", "Deny"]);
    });
});

describe("hostPermissionActionsFor", () => {
    it.each(["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"])("names the answers as the card in the chat does (%s)", (locale) => {
        const { allow, decline } = hostPermissionText(locale);

        expect(hostPermissionActionsFor(locale).map((action) => action.buttonTitle)).toStrictEqual([decline, allow]);
    });

    it("gives Traditional Chinese for a Traditional script or region", () => {
        expect(hostPermissionActionsFor("zh-Hant-TW").map((action) => action.buttonTitle)).toStrictEqual(["拒絕", "允許一次"]);
        expect(hostPermissionActionsFor("zh-CN").map((action) => action.buttonTitle)).toStrictEqual(["拒绝", "允许一次"]);
    });
});
