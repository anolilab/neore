import { describe, expect, it } from "vitest";

import { mcpNameKey, storedToolMode } from "./mcp-tool-key";
import type { ToolPermissionOverrides } from "./tool-permissions";
import { resolveToolPermission, serverToolDescriptors } from "./tool-permissions";

const descriptorOf = async (name: string, url: string) => (await serverToolDescriptors({ name, url }))("write");

describe("the stored choice for a tool of an added server", () => {
    it("counts an allow only under the name and address it was given for, in a run nobody watches too", async () => {
        const given = await descriptorOf("Files", "https://files.example/mcp");
        const overrides: ToolPermissionOverrides = { [given.key]: "auto" };

        for (const headless of [false, true]) {
            const asks = headless ? "off" : "ask";

            expect(resolveToolPermission(given, overrides, { headless })).toBe("auto");
            expect(resolveToolPermission(await descriptorOf("Files", "https://other.example/mcp"), overrides, { headless })).toBe(asks);
            expect(resolveToolPermission(await descriptorOf("Renamed", "https://files.example/mcp"), overrides, { headless })).toBe(asks);
        }
    });

    it("keeps Ask and Off for a changed address, and does not count an allow that names no address", async () => {
        const moved = await descriptorOf("Files", "https://other.example/mcp");

        expect(storedToolMode({ "mcp:Files:write": "off" }, moved.key)).toBe("off");
        expect(storedToolMode({ "mcp:Files:write": "ask", [moved.key]: "auto" }, moved.key)).toBe("ask");
        expect(storedToolMode({ "mcp:Files:write": "auto" }, moved.key)).toBeUndefined();
        expect(storedToolMode({ "mcp:Files:write": "auto" }, "mcp:Files:write")).toBeUndefined();
        expect(storedToolMode({ "connector:files:write": "auto" }, "connector:files:write")).toBe("auto");
    });

    it("finds the name in a key whose server or tool name holds a colon", async () => {
        const { key } = (await serverToolDescriptors({ name: "Files: work", url: "https://files.example/mcp" }))("read:all");

        expect(mcpNameKey(key)).toBe("mcp:Files: work:read:all");
    });
});
