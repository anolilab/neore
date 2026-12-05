/**
 * The permission layer's own rules for `scheduleFollowUp`: it always asks, never takes "always allow", and is removed from every
 * headless run whatever the person set and whatever approval the run claims to have inherited. The headless case is the one
 * `BUILTIN_TOOLS_NOT_HEADLESS` carries: remove that entry and it fails.
 */
import { describe, expect, it } from "vitest";

import scheduleFollowUpTool from "../tools/schedule-follow-up";
import { BUILTIN_TOOLS_NOT_HEADLESS, BUILTIN_TOOLS_PRIVATE_CHAT_ONLY } from "./person-tools";
import {
    ALWAYS_ALLOW_REFUSED_BUILTINS,
    applyToolPermissions,
    BUILTIN_TOOLS_ASK_BY_DEFAULT,
    defaultToolPermission,
    isAlwaysAllowRefused,
    resolveToolPermission,
    toolPermissionKey,
} from "./tool-permissions";

const NAME = "scheduleFollowUp";
const descriptor = { key: toolPermissionKey("builtin", NAME), source: "builtin" as const };

describe("scheduleFollowUp permissions", () => {
    it("asks by default", () => {
        expect(BUILTIN_TOOLS_ASK_BY_DEFAULT.has(NAME)).toBe(true);
        expect(defaultToolPermission("builtin", undefined, NAME)).toBe("ask");
    });

    it("takes no 'always allow'", () => {
        expect(ALWAYS_ALLOW_REFUSED_BUILTINS.has(NAME)).toBe(true);
        expect(isAlwaysAllowRefused(descriptor.key)).toBe(true);
    });

    it("is private-chat-only, so a chat shared after the call stores no prompt text", () => {
        expect(BUILTIN_TOOLS_PRIVATE_CHAT_ONLY).toContain(NAME);
    });

    it("is removed from a headless run, even when the person set it to auto and the run claims an inherited approval", () => {
        expect(BUILTIN_TOOLS_NOT_HEADLESS.has(NAME)).toBe(true);
        expect(resolveToolPermission(descriptor, undefined, { headless: true })).toBe("off");
        expect(resolveToolPermission(descriptor, { [descriptor.key]: "auto" }, { headless: true })).toBe("off");
        expect(resolveToolPermission(descriptor, undefined, { headless: true, headlessApproved: new Set([NAME]), headlessCanAsk: true })).toBe("off");
    });

    it("still asks under an `auto` override or a time-boxed allow: the real tool's own check is not lifted", async () => {
        const now = Date.UTC(2026, 11, 2, 12, 0);
        const withAuto = applyToolPermissions({ [NAME]: scheduleFollowUpTool }, () => descriptor, { [descriptor.key]: "auto" });
        const withGrant = applyToolPermissions({ [NAME]: scheduleFollowUpTool }, () => descriptor, undefined, {
            now,
            timedGrants: { [descriptor.key]: now + 3_600_000 },
        });

        for (const { tools } of [withAuto, withGrant]) {
            const { needsApproval } = tools[NAME] as unknown as { needsApproval: (input: unknown, options: unknown) => unknown };

            await expect(Promise.resolve(needsApproval.call({ ...tools[NAME], ctx: {} }, {}, { messages: [], toolCallId: "call-1" }))).resolves.toBe(true);
        }
    });
});
