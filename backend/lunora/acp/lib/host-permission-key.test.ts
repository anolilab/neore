import { describe, expect, it } from "vitest";

import { parseHostPermissionKey } from "./host-permission-key";

describe("parseHostPermissionKey", () => {
    it("reads the stream and the slot of the pause", () => {
        expect(parseHostPermissionKey("host_permission:k17abc_DEF-9:12")).toStrictEqual({ streamId: "k17abc_DEF-9" });
        expect(parseHostPermissionKey("host_permission:s:0")).toStrictEqual({ streamId: "s" });
    });

    it.each([
        "",
        "host_permission:",
        "host_permission:stream-1",
        "host_permission::3",
        "host_permission:stream-1:",
        "host_permission:stream-1:-1",
        "host_permission:stream-1:1.5",
        "host_permission:stream-1:12345678901234567",
        "host_permission:stream 1:3",
        `host_permission:${"s".repeat(65)}:3`,
        "Host_permission:stream-1:3",
        "tool_approval:stream-1:3",
    ])("reads %j as no pause", (key) => {
        expect(parseHostPermissionKey(key)).toBeUndefined();
    });
});
