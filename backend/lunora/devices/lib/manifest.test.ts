import { describe, expect, it } from "vitest";

import { MAX_MANIFEST_OFFERS, MAX_MANIFEST_TOOLS } from "./constants";
import { parseFilesFolders, parseManifestTools } from "./manifest";

const tool = (overrides: Record<string, unknown> = {}) => {
    return {
        description: "Reads a file",
        inputSchema: { properties: { path: { type: "string" } }, type: "object" },
        kind: "fs",
        name: "fs_read",
        readOnly: true,
        ...overrides,
    };
};

describe("parseManifestTools", () => {
    it("accepts a well-formed tool list", () => {
        expect(parseManifestTools([tool(), tool({ kind: "shell", name: "shell_run", readOnly: false })])).toHaveLength(2);
    });

    it.each([
        ["a bad name", { name: "Fs Read" }],
        ["a coding-agent command name", { name: "acp_send" }],
        ["an unknown kind", { kind: "network" }],
        ["a non-object schema", { inputSchema: { type: "string" } }],
        ["a missing readOnly", { readOnly: undefined }],
    ])("refuses %s", (_label, overrides) => {
        expect(parseManifestTools([tool(overrides)])).toBeNull();
    });

    it("refuses duplicates, too many tools and oversized schemas", () => {
        expect(parseManifestTools([tool(), tool()])).toBeNull();
        expect(parseManifestTools(Array.from({ length: MAX_MANIFEST_TOOLS + 1 }, (_, index) => tool({ name: `t${String(index)}` })))).toBeNull();
        expect(parseManifestTools([tool({ inputSchema: { description: "x".repeat(20_000), type: "object" } })])).toBeNull();
    });

    it.each(["acp_start", "acp_send", "acp_cancel", "acp_permission_answer", "acp_set_config", "acp_clone"])(
        "refuses a tool named like the backend's coding-agent call %s",
        (name) => {
            expect(parseManifestTools([tool({ name })])).toBeNull();
        },
    );

    it("refuses any other name in the reserved acp_ namespace, so a later command name can never collide", () => {
        expect(parseManifestTools([tool({ name: "acp_backup" })])).toBeNull();
    });

    it.each(["instructions_list", "instructions_read", "skills_list", "skills_read"])("drops %s: only the settings start one, never a chat", (name) => {
        expect(parseManifestTools([tool(), tool({ name })])?.map((entry) => entry.name)).toEqual(["fs_read"]);
    });

    it("truncates long descriptions", () => {
        expect(parseManifestTools([tool({ description: "x".repeat(5000) })])?.[0]?.description).toHaveLength(2000);
    });
});

describe("parseFilesFolders", () => {
    it("reads the folder ids a manifest reports, once each", () => {
        expect(parseFilesFolders(["f1", "f2", "f1"])).toEqual(["f1", "f2"]);
        expect(parseFilesFolders([])).toEqual([]);
    });

    it("reads an absent field as none (a build that predates it), never as an error", () => {
        expect(parseFilesFolders(undefined)).toBeUndefined();
    });

    it.each([
        ["not a list", "f1"],
        ["an object", { f1: true }],
        ["a non-string id", ["f1", 2]],
        ["an empty id", ["f1", ""]],
        ["an id over 128 characters", ["x".repeat(129)]],
        ["more ids than a manifest offers pairs", Array.from({ length: MAX_MANIFEST_OFFERS + 1 }, (_, index) => `f${String(index)}`)],
    ])("reads %s as none, so a malformed field never switches a view on", (_label, value) => {
        expect(parseFilesFolders(value)).toEqual([]);
    });
});
