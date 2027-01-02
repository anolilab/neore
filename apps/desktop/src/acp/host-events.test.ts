import { describe, expect, it } from "vitest";

import type { PermissionRequestEvent } from "./host-events";
import { capPermissionRequest, capSessionInfo, wireBytes } from "./host-events";

describe("capSessionInfo", () => {
    const info = (nativeSessionId: string) => capSessionInfo({ agentKey: "claude", agentLabel: "Claude", folderId: "f", folderLabel: "d", nativeSessionId });

    it("keeps an agent session id of 256 UTF-8 bytes, which is what the core accepts", () => {
        const id = "é".repeat(128);

        expect(info(id).nativeSessionId).toBe(id);
    });

    it("drops one longer in bytes even when short in characters, rather than cutting it into another id", () => {
        expect(info("é".repeat(129))).not.toHaveProperty("nativeSessionId");
        expect(info("x".repeat(257))).not.toHaveProperty("nativeSessionId");
    });

    it("keeps that the agent works without the project's own settings", () => {
        expect(capSessionInfo({ agentKey: "claude", agentLabel: "Claude", folderId: "f", folderLabel: "d", withoutProject: true })).toMatchObject({ withoutProject: true });
        expect(info("x")).not.toHaveProperty("withoutProject");
    });
});

const request = (fields: Partial<PermissionRequestEvent> = {}): PermissionRequestEvent => {
    return {
        kind: "permission_request",
        options: [{ kind: "allow_once", name: "Allow", optionId: "a" }],
        requestId: "r1",
        tool: "Run tests",
        ...fields,
    };
};

describe("capPermissionRequest", () => {
    it("sends a request that fits as complete", () => {
        expect(capPermissionRequest(request({ command: "pnpm test", target: "src/a.ts" }))).toMatchObject({ command: "pnpm test", complete: true, target: "src/a.ts" });
    });

    it("says so when the command or the target had to be cut, so a remote allow is never offered for it", () => {
        const longCommand = capPermissionRequest(request({ command: "x".repeat(10_001) }));
        const longTarget = capPermissionRequest(request({ target: "y".repeat(2001) }));

        expect(longCommand.complete).toBe(false);
        expect(longCommand.command).toHaveLength(10_000);
        expect(longTarget.complete).toBe(false);
        expect(longTarget.target).toHaveLength(2000);
    });

    it("cuts a command before an emoji rather than through it, and says it was cut", () => {
        const capped = capPermissionRequest(request({ command: `${"x".repeat(9999)}😀` }));

        expect(capped.command).toBe("x".repeat(9999));
        expect(capped.complete).toBe(false);
    });

    it("cuts the tool, the folder and an option's name before an emoji too", () => {
        const capped = capPermissionRequest(
            request({
                folder: `${"f".repeat(499)}😀`,
                options: [{ kind: "allow_once", name: `${"n".repeat(199)}😀`, optionId: "a" }],
                tool: `${"t".repeat(499)}😀`,
            }),
        );

        expect(capped.tool).toBe("t".repeat(499));
        expect(capped.folder).toBe("f".repeat(499));
        expect(capped.options[0]?.name).toBe("n".repeat(199));
    });

    it("carries the tool kind, cut to the backend's limit, and none when the request has none", () => {
        const long = request({ toolKind: "k".repeat(100) });

        expect(capPermissionRequest(request({ toolKind: "execute" })).toolKind).toBe("execute");
        expect(capPermissionRequest(long).toolKind).toHaveLength(64);
        expect(capPermissionRequest(request())).not.toHaveProperty("toolKind");
    });

    it("keeps a request incomplete that the session already found incomplete", () => {
        expect(capPermissionRequest(request({ command: "ls", complete: false })).complete).toBe(false);
    });

    it("carries a plan that fits whole, and none when the request has none", () => {
        expect(capPermissionRequest(request({ plan: "1. Read" }))).toMatchObject({ complete: true, plan: "1. Read" });
        expect(capPermissionRequest(request())).not.toHaveProperty("plan");
    });

    it("cuts a plan to the backend's limit and says the request is not whole", () => {
        const capped = capPermissionRequest(request({ plan: "p".repeat(40_001) }));

        expect(capped.complete).toBe(false);
        expect(capped.plan).toHaveLength(40_000);
    });

    it("cuts a plan within the limit that would not fit in one post, beside a full command", () => {
        const capped = capPermissionRequest(request({ command: "漢".repeat(10_000), plan: "漢".repeat(40_000) }));

        expect(wireBytes(capped)).toBeLessThanOrEqual(150_000);
        expect(capped.complete).toBe(false);
        expect(capped.plan?.length).toBeGreaterThan(30_000);
    });
});
