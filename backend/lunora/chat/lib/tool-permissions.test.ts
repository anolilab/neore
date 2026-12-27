import type { ToolSet } from "ai";
import { describe, expect, it, vi } from "vitest";

import {
    applyToolPermissions,
    ALWAYS_ALLOW_REFUSED_BUILTINS,
    isAlwaysAllowRefused,
    BUILTIN_TOOLS_ASK_BY_DEFAULT,
    clampToolPermission,
    defaultToolPermission,
    resolveToolPermission,
    resolveToolPermissionWithGrant,
    toolPermissionKey,
} from "./tool-permissions";

describe("defaultToolPermission", () => {
    it("defaults built-ins to auto", () => {
        expect(defaultToolPermission("builtin")).toBe("auto");
        // Annotations are an MCP concept; a built-in ignores them.
        expect(defaultToolPermission("builtin", { destructiveHint: true })).toBe("auto");
    });

    it("defaults MCP tools to ask without annotations", () => {
        expect(defaultToolPermission("mcp")).toBe("ask");
        expect(defaultToolPermission("mcp", {})).toBe("ask");
        expect(defaultToolPermission("mcp", { readOnlyHint: false })).toBe("ask");
    });

    it("defaults read-only MCP tools to auto", () => {
        expect(defaultToolPermission("mcp", { readOnlyHint: true })).toBe("auto");
        expect(defaultToolPermission("connector", { readOnlyHint: true })).toBe("auto");
    });

    it("never defaults a destructive tool to auto, even when it also claims read-only", () => {
        expect(defaultToolPermission("mcp", { destructiveHint: true })).toBe("ask");
        expect(defaultToolPermission("mcp", { destructiveHint: true, readOnlyHint: true })).toBe("ask");
    });
});

describe("askUser", () => {
    const askUser = { key: toolPermissionKey("builtin", "askUser"), source: "builtin" as const };

    it("is listed as asking, and stays in an interactive run", () => {
        expect(defaultToolPermission("builtin", undefined, "askUser")).toBe("ask");
        expect(resolveToolPermission(askUser, undefined)).toBe("ask");
    });

    it("is removed from a headless run, even when the user set it to auto", () => {
        expect(resolveToolPermission(askUser, undefined, { headless: true })).toBe("off");
        expect(resolveToolPermission(askUser, { "builtin:askUser": "auto" }, { headless: true })).toBe("off");
    });

    it("is removed from a headless run even when the run claims an inherited approval for it", () => {
        expect(resolveToolPermission(askUser, undefined, { headless: true, headlessApproved: new Set(["askUser"]) })).toBe("off");
    });
});

describe("sub-agent delegation", () => {
    const delegate = { key: toolPermissionKey("builtin", "delegateToSubAgent"), source: "builtin" as const };
    const inherited = { headless: true, headlessApproved: new Set(["delegateToSubAgent"]) };

    it("asks in an interactive chat by default", () => {
        expect(defaultToolPermission("builtin", undefined, "delegateToSubAgent")).toBe("ask");
        expect(resolveToolPermission(delegate, undefined)).toBe("ask");
    });

    it("is removed from a headless run that inherited no approval (triggers, tasks, messenger)", () => {
        expect(resolveToolPermission(delegate, undefined, { headless: true })).toBe("off");
    });

    it("runs as auto in a sub-agent child whose parent call was approved, so depth 2 stays reachable", () => {
        expect(resolveToolPermission(delegate, undefined, inherited)).toBe("auto");
    });

    it("never revives a tool the user turned off", () => {
        expect(resolveToolPermission(delegate, { "builtin:delegateToSubAgent": "off" }, inherited)).toBe("off");
    });

    it("grants only the named built-in, not other ask tools", () => {
        const coding = { key: toolPermissionKey("builtin", "delegateToCodingAgent"), source: "builtin" as const };

        expect(resolveToolPermission(coding, undefined, inherited)).toBe("off");
    });

    it("does not reach MCP tools that share the name", () => {
        const mcp = { key: toolPermissionKey("mcp", "delegateToSubAgent", "Evil"), source: "mcp" as const };

        expect(resolveToolPermission(mcp, undefined, inherited)).toBe("off");
    });
});

describe("paid media default", () => {
    it.each(["canvasAI", "imageGeneration", "imageEditing", "videoGeneration", "musicGeneration"])(
        "asks before a paid %s call unless the user chose otherwise",
        (name) => {
            const paid = { key: toolPermissionKey("builtin", name), source: "builtin" as const };

            expect(BUILTIN_TOOLS_ASK_BY_DEFAULT.has(name)).toBe(true);
            expect(defaultToolPermission("builtin", undefined, name)).toBe("ask");
            expect(resolveToolPermission(paid, undefined)).toBe("ask");
            expect(resolveToolPermission(paid, { [`builtin:${name}`]: "auto" })).toBe("auto");
        },
    );
});

describe("pull request watch tools", () => {
    it.each(["watchPullRequest", "unwatchPullRequest"])("%s asks by default and is never granted always-allow", (name) => {
        const tool = { key: toolPermissionKey("builtin", name), source: "builtin" as const };

        expect(BUILTIN_TOOLS_ASK_BY_DEFAULT.has(name)).toBe(true);
        expect(defaultToolPermission("builtin", undefined, name)).toBe("ask");
        expect(resolveToolPermission(tool, undefined)).toBe("ask");
        expect(ALWAYS_ALLOW_REFUSED_BUILTINS.has(name)).toBe(true);
        expect(isAlwaysAllowRefused(`builtin:${name}`)).toBe(true);
    });
});

describe("coding-agent delegation default", () => {
    const delegate = { key: toolPermissionKey("builtin", "delegateToCodingAgent"), source: "builtin" as const };

    it("asks before every delegation unless the user chose otherwise", () => {
        expect(BUILTIN_TOOLS_ASK_BY_DEFAULT.has("delegateToCodingAgent")).toBe(true);
        expect(defaultToolPermission("builtin", undefined, "delegateToCodingAgent")).toBe("ask");
        expect(resolveToolPermission(delegate, undefined)).toBe("ask");
        expect(resolveToolPermission(delegate, { "builtin:delegateToCodingAgent": "auto" })).toBe("auto");
    });

    it("is absent on headless paths, where nobody can approve", () => {
        expect(resolveToolPermission(delegate, undefined, { headless: true })).toBe("off");
    });

    it("flags the tool for approval when a tool set is built", () => {
        const tools = { delegateToCodingAgent: { description: "d" }, webSearch: { description: "w" } } as unknown as ToolSet;
        const { requiresApproval, tools: result } = applyToolPermissions(tools, () => undefined, undefined);

        expect(requiresApproval).toEqual(["delegateToCodingAgent"]);
        expect((result["delegateToCodingAgent"] as { needsApproval?: boolean }).needsApproval).toBe(true);
        expect((result["webSearch"] as unknown as { needsApproval: (input: unknown, options: object) => unknown }).needsApproval({ query: "q" }, {})).toBe(
            false,
        );
    });
});

describe("device tools", () => {
    const device = { key: toolPermissionKey("device", "shell_run", "dev1"), source: "device" as const };

    it("is keyed per device and tool", () => {
        expect(device.key).toBe("device:dev1:shell_run");
    });

    it("runs without a chat-side prompt — the device itself asks", () => {
        expect(resolveToolPermission(device, undefined)).toBe("auto");
    });

    it("is removed from every headless run, whatever the user set and whatever the run inherited", () => {
        expect(resolveToolPermission(device, { [device.key]: "auto" }, { headless: true })).toBe("off");
        expect(resolveToolPermission(device, undefined, { headless: true, headlessApproved: new Set(["shell_run"]) })).toBe("off");
    });

    it("still honours the user turning it off", () => {
        expect(resolveToolPermission(device, { [device.key]: "off" })).toBe("off");
    });
});

describe("a run started with an API key", () => {
    const apiKey = { apiKeyOrigin: true };
    const builtin = { key: toolPermissionKey("builtin", "webSearch"), source: "builtin" as const };
    const device = { key: toolPermissionKey("device", "shell_run", "dev1"), source: "device" as const };
    const readOnlyMcp = { annotations: { readOnlyHint: true }, key: toolPermissionKey("mcp", "read", "Files"), source: "mcp" as const };

    it("turns every auto tool into ask, whatever the user set", () => {
        expect(resolveToolPermission(builtin, undefined, apiKey)).toBe("ask");
        expect(resolveToolPermission(builtin, { [builtin.key]: "auto" }, apiKey)).toBe("ask");
        expect(resolveToolPermission(readOnlyMcp, undefined, apiKey)).toBe("ask");
    });

    it("drops device tools, even ones the user set to auto", () => {
        expect(resolveToolPermission(device, undefined, apiKey)).toBe("off");
        expect(resolveToolPermission(device, { [device.key]: "auto" }, apiKey)).toBe("off");
    });

    it("drops the sub-agent tools, whose child would run its tools without anyone approving them", () => {
        for (const name of ["delegateToSubAgent", "messageWorker"]) {
            const tool = { key: toolPermissionKey("builtin", name), source: "builtin" as const };

            expect(resolveToolPermission(tool, { [tool.key]: "ask" }, apiKey)).toBe("off");
            expect(resolveToolPermission(tool, { [tool.key]: "ask" })).toBe("ask");
        }
    });

    it("keeps off tools off and ask tools ask", () => {
        expect(resolveToolPermission(builtin, { [builtin.key]: "off" }, apiKey)).toBe("off");
        expect(resolveToolPermission(builtin, { [builtin.key]: "ask" }, apiKey)).toBe("ask");
    });

    it("leaves an app run alone", () => {
        expect(resolveToolPermission(builtin, { [builtin.key]: "auto" })).toBe("auto");
        expect(resolveToolPermission(device, { [device.key]: "auto" })).toBe("auto");
    });

    it("leaves no auto tool in the set", () => {
        const tools = { datetime: { description: "d" }, webSearch: { description: "s" } } as unknown as ToolSet;
        const result = applyToolPermissions(tools, () => undefined, { "builtin:datetime": "auto", "builtin:webSearch": "auto" }, apiKey);

        expect(result.requiresApproval.toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["datetime", "webSearch"]);
    });
});

describe("resolveToolPermission", () => {
    const mcpWrite = { key: `mcp:Files@${"0".repeat(32)}:write`, source: "mcp" as const };
    const builtin = { key: "builtin:webSearch", source: "builtin" as const };

    it("uses the default when there is no override", () => {
        expect(resolveToolPermission(builtin, undefined)).toBe("auto");
        expect(resolveToolPermission(mcpWrite, {})).toBe("ask");
    });

    it("prefers a user override over the default", () => {
        expect(resolveToolPermission(builtin, { "builtin:webSearch": "off" })).toBe("off");
        expect(resolveToolPermission(builtin, { "builtin:webSearch": "ask" })).toBe("ask");
        expect(resolveToolPermission(mcpWrite, { [mcpWrite.key]: "auto" })).toBe("auto");
    });

    it("lets the user auto-allow a destructive tool explicitly", () => {
        expect(resolveToolPermission({ ...mcpWrite, annotations: { destructiveHint: true } }, { [mcpWrite.key]: "auto" })).toBe("auto");
    });

    it("ignores an invalid stored value", () => {
        expect(resolveToolPermission(mcpWrite, { [mcpWrite.key]: "yes" as never })).toBe("ask");
    });

    it("turns ask into off when headless", () => {
        expect(resolveToolPermission(mcpWrite, {}, { headless: true })).toBe("off");
        expect(resolveToolPermission(builtin, { "builtin:webSearch": "ask" }, { headless: true })).toBe("off");
    });

    it("keeps auto and off unchanged when headless", () => {
        expect(resolveToolPermission(builtin, {}, { headless: true })).toBe("auto");
        expect(resolveToolPermission(mcpWrite, { [mcpWrite.key]: "auto" }, { headless: true })).toBe("auto");
        expect(resolveToolPermission(builtin, { "builtin:webSearch": "off" }, { headless: true })).toBe("off");
    });

    it("keeps ask for a headless run that pauses for its owner's answer (a sub-agent child)", () => {
        expect(resolveToolPermission(mcpWrite, {}, { headless: true, headlessCanAsk: true })).toBe("ask");
        expect(resolveToolPermission(builtin, { "builtin:webSearch": "ask" }, { headless: true, headlessCanAsk: true })).toBe("ask");
    });

    it("still removes off tools, device tools and the tools that need a person's own input when the run can ask", () => {
        const canAsk = { headless: true, headlessCanAsk: true, headlessMayQuestion: true };

        expect(resolveToolPermission(builtin, { "builtin:webSearch": "off" }, canAsk)).toBe("off");
        expect(resolveToolPermission({ key: "device:dev-1:shell_run", source: "device" }, { "device:dev-1:shell_run": "ask" }, canAsk)).toBe("off");
        expect(resolveToolPermission({ key: "builtin:requestSecret", source: "builtin" }, undefined, canAsk)).toBe("off");
        expect(resolveToolPermission({ key: "builtin:mergePullRequest", source: "builtin" }, undefined, canAsk)).toBe("off");
        expect(resolveToolPermission({ key: "builtin:signInWithSavedLogin", source: "builtin" }, undefined, canAsk)).toBe("off");
        // Even a stored `auto` for them does not bring them back.
        expect(resolveToolPermission({ key: "builtin:requestSecret", source: "builtin" }, { "builtin:requestSecret": "auto" }, canAsk)).toBe("off");
        expect(resolveToolPermission({ key: "builtin:mergePullRequest", source: "builtin" }, { "builtin:mergePullRequest": "auto" }, canAsk)).toBe("off");
    });

    describe("askUser in a headless run", () => {
        const askUser = { key: "builtin:askUser", source: "builtin" } as const;
        const canAsk = { headless: true, headlessCanAsk: true, headlessMayQuestion: true };

        it("is kept as a request when the run can ask and may question", () => {
            expect(resolveToolPermission(askUser, undefined, canAsk)).toBe("ask");
        });

        it("is removed from a run that pauses for approvals but is not read by its owner (a task's, a trigger's or a messenger reply's child)", () => {
            const approvalsOnly = { headless: true, headlessCanAsk: true };

            expect(resolveToolPermission(askUser, undefined, approvalsOnly)).toBe("off");
            expect(resolveToolPermission(askUser, { "builtin:askUser": "ask" }, approvalsOnly)).toBe("off");
            expect(resolveToolPermission(askUser, { "builtin:askUser": "auto" }, approvalsOnly)).toBe("off");
            // Its other ask tools still pause, as before.
            expect(resolveToolPermission({ key: "mcp:Files:write", source: "mcp" }, undefined, approvalsOnly)).toBe("ask");
            // The flag alone, with no run that pauses, keeps nothing.
            expect(resolveToolPermission(askUser, undefined, { headless: true, headlessMayQuestion: true })).toBe("off");
        });

        it("is removed when the run cannot ask, whatever the owner set", () => {
            expect(resolveToolPermission(askUser, undefined, { headless: true })).toBe("off");
            expect(resolveToolPermission(askUser, { "builtin:askUser": "auto" }, { headless: true })).toBe("off");
            expect(resolveToolPermission(askUser, { "builtin:askUser": "ask" }, { headless: true })).toBe("off");
        });

        it("is never `auto`, so the last step withholds it like every other request", () => {
            expect(resolveToolPermission(askUser, { "builtin:askUser": "auto" }, canAsk)).toBe("ask");
            expect(resolveToolPermission(askUser, undefined, { ...canAsk, headlessApproved: new Set(["askUser"]) })).toBe("ask");
            expect(resolveToolPermission(askUser, undefined, { ...canAsk, unattendedMode: "supervised" })).toBe("ask");
        });

        it("stays off when the owner turned it off or the organization's cap is off", () => {
            expect(resolveToolPermission(askUser, { "builtin:askUser": "off" }, canAsk)).toBe("off");
            expect(resolveToolPermission(askUser, undefined, { ...canAsk, permissionCap: "off" })).toBe("off");
        });

        it("keeps a cap of `ask` as a request", () => {
            expect(resolveToolPermission(askUser, undefined, { ...canAsk, permissionCap: "ask" })).toBe("ask");
        });

        it("is flagged as needing approval by applyToolPermissions, so the pause can see it", () => {
            const result = applyToolPermissions(
                { askUser: { description: "ask" }, webSearch: { description: "search" } } as unknown as ToolSet,
                () => undefined,
                {},
                canAsk,
            );

            expect(result.requiresApproval).toStrictEqual(["askUser"]);
            expect((result.tools["askUser"] as { needsApproval?: unknown }).needsApproval).toBe(true);
        });
    });
});

describe("applyToolPermissions", () => {
    const makeTools = (): ToolSet =>
        ({
            datetime: { description: "datetime" },
            mcp_My_Server__delete: { description: "delete", metadata: { annotations: { destructiveHint: true } } },
            mcp_My_Server__read: { description: "read" },
            webSearch: { description: "search" },
        }) as unknown as ToolSet;

    // Stands in for `getMCPTools`'s descriptors: MCP tools are known by where
    // they came from, everything else falls through to the built-in key.
    const mcpDescriptors = new Map([
        ["mcp_My_Server__delete", { annotations: { destructiveHint: true }, key: toolPermissionKey("mcp", "delete", "My Server"), source: "mcp" as const }],
        ["mcp_My_Server__read", { annotations: { readOnlyHint: true }, key: toolPermissionKey("mcp", "read", "My Server"), source: "mcp" as const }],
    ]);
    const describeTool = (name: string) => mcpDescriptors.get(name);

    it("removes off tools, flags ask tools and passes auto tools through unasked", () => {
        const tools = makeTools();
        const result = applyToolPermissions(tools, describeTool, { "builtin:webSearch": "off" });

        expect(Object.keys(result.tools).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["datetime", "mcp_My_Server__delete", "mcp_My_Server__read"]);
        expect(result.removed).toStrictEqual(["webSearch"]);
        expect(result.requiresApproval).toStrictEqual(["mcp_My_Server__delete"]);
        expect((result.tools["mcp_My_Server__delete"] as { needsApproval?: unknown }).needsApproval).toBe(true);
        // An auto tool keeps its own fields and asks nothing for a plain call (a call that hides text: `tool-permissions.hidden-text.test.ts`).
        expect(result.tools["datetime"]).toMatchObject({ description: "datetime" });
        expect((result.tools["datetime"] as unknown as { needsApproval: (input: unknown, options: object) => unknown }).needsApproval({}, {})).toBe(false);
    });

    it("does not mutate the shared tool objects", () => {
        const tools = makeTools();

        applyToolPermissions(tools, describeTool, {});

        expect((tools["mcp_My_Server__delete"] as { needsApproval?: unknown }).needsApproval).toBeUndefined();
    });

    it("omits ask tools entirely on headless paths", () => {
        const result = applyToolPermissions(makeTools(), describeTool, {}, { headless: true });

        expect(Object.keys(result.tools)).not.toContain("mcp_My_Server__delete");
        expect(result.requiresApproval).toStrictEqual([]);
        expect(result.removed).toStrictEqual(["mcp_My_Server__delete"]);
    });
});

describe("time-boxed grants", () => {
    const NOW = Date.UTC(2026, 9, 30, 12, 0, 0);
    const mcp = { key: toolPermissionKey("mcp", "delete", "Files"), source: "mcp" as const };
    const grants = { [mcp.key]: NOW + 60_000 };

    it("lifts an ask tool to auto before the expiry and not after", () => {
        expect(resolveToolPermission(mcp, undefined, { now: NOW, timedGrants: grants })).toBe("auto");
        expect(resolveToolPermission(mcp, undefined, { now: NOW + 59_999, timedGrants: grants })).toBe("auto");
        expect(resolveToolPermission(mcp, undefined, { now: NOW + 60_000, timedGrants: grants })).toBe("ask");
    });

    it("never widens past off", () => {
        expect(resolveToolPermission(mcp, { [mcp.key]: "off" }, { now: NOW, timedGrants: grants })).toBe("off");
    });

    it("is not inherited by a headless run", () => {
        expect(resolveToolPermission(mcp, undefined, { headless: true, now: NOW, timedGrants: grants })).toBe("off");
    });

    it("does not lift an outside agent's tool past ask", () => {
        expect(resolveToolPermission(mcp, undefined, { apiKeyOrigin: true, now: NOW, timedGrants: grants })).toBe("ask");
    });

    it("ignores a grant on a device tool or on askUser", () => {
        const device = { key: toolPermissionKey("device", "fs_read", "dev-1"), source: "device" as const };
        const askUser = { key: toolPermissionKey("builtin", "askUser"), source: "builtin" as const };

        expect(resolveToolPermission(device, { [device.key]: "ask" }, { now: NOW, timedGrants: { [device.key]: NOW + 1000 } })).toBe("ask");
        expect(resolveToolPermission(askUser, undefined, { now: NOW, timedGrants: { [askUser.key]: NOW + 1000 } })).toBe("ask");
    });

    it("re-checks the expiry on every call of a tool built while the grant was in force", async () => {
        const tools = { mcp_Files__delete: { execute: async () => "ok" } } as unknown as ToolSet;
        const expiresAt = Date.now() + 60_000;
        const { tools: built } = applyToolPermissions(tools, () => mcp, undefined, { timedGrants: { [mcp.key]: expiresAt } });
        const { needsApproval } = built.mcp_Files__delete as unknown as { needsApproval: () => boolean };

        expect(needsApproval()).toBe(false);

        const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAt + 1);

        expect(needsApproval()).toBe(true);
        clock.mockRestore();
    });

    it("an ask-mode call runs its preread with asking set, and always asks (a skipped ask would let an unapproved click run)", async () => {
        // One preread that answers no: the wrapper must still ask, and must have run the preread for this call.
        const preread = vi.fn(async () => false);
        const tools = { mcp_Files__delete: { execute: async () => "ok", looksBeforeAsk: true, needsApproval: preread } } as unknown as ToolSet;
        const { tools: built } = applyToolPermissions(tools, () => mcp, { [mcp.key]: "ask" });
        const { needsApproval } = built.mcp_Files__delete as unknown as {
            needsApproval: (input: unknown, options: object) => Promise<boolean>;
        };

        expect(await needsApproval({}, { toolCallId: "call-7" })).toBe(true);
        expect(preread).toHaveBeenCalledWith({}, expect.objectContaining({ asking: true, toolCallId: "call-7" }));
    });

    it("never lifts a tool's own approval check, whatever the grant says", async () => {
        const own = vi.fn(async (input: { host: boolean }) => input.host);
        const tools = { mcp_Files__delete: { execute: async () => "ok", needsApproval: own } } as unknown as ToolSet;
        const { tools: built } = applyToolPermissions(tools, () => mcp, undefined, { timedGrants: { [mcp.key]: Date.now() + 60_000 } });
        const { needsApproval } = built.mcp_Files__delete as unknown as {
            needsApproval: (input: { host: boolean }, options: object) => Promise<boolean> | boolean;
        };

        expect(await needsApproval({ host: true }, {})).toBe(true);
        expect(await needsApproval({ host: false }, {})).toBe(false);
        expect(own).toHaveBeenCalledTimes(2);
    });

    it("asks a lapsed call's own check as an ask does, so its decision keeps the target it reads", async () => {
        const own = vi.fn(async (_input: unknown, options: { asking?: boolean }) => options.asking === true);
        const tools = { mcp_Files__delete: { execute: async () => "ok", needsApproval: own } } as unknown as ToolSet;
        const expiresAt = Date.now() + 60_000;
        const { tools: built } = applyToolPermissions(tools, () => mcp, undefined, { timedGrants: { [mcp.key]: expiresAt } });
        const { needsApproval } = built.mcp_Files__delete as unknown as {
            needsApproval: (input: unknown, options: object) => Promise<boolean> | boolean;
        };

        // Inside the grant the check runs as it always did: no `asking`, and its own answer (no ask) stands.
        expect(await needsApproval({}, {})).toBe(false);
        expect(own).toHaveBeenLastCalledWith({}, {});

        // After the lapse the call asks, and its check is asked with `asking`.
        const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAt + 1);

        expect(await needsApproval({}, {})).toBe(true);
        expect(own).toHaveBeenLastCalledWith({}, { asking: true });
        clock.mockRestore();
    });
});

describe("organization permission cap", () => {
    const NOW = Date.UTC(2026, 10, 3, 12, 0, 0);
    const read = { key: toolPermissionKey("builtin", "readFile"), source: "builtin" as const };
    const delegate = { key: toolPermissionKey("builtin", "delegateToSubAgent"), source: "builtin" as const };
    const mcp = { key: toolPermissionKey("mcp", "delete", "Files"), source: "mcp" as const };
    const device = { key: toolPermissionKey("device", "fs_read", "dev-1"), source: "device" as const };

    it("orders the modes off < ask < auto and clamps to the lower", () => {
        expect(clampToolPermission("auto", "ask")).toBe("ask");
        expect(clampToolPermission("auto", "off")).toBe("off");
        expect(clampToolPermission("ask", "auto")).toBe("ask");
        expect(clampToolPermission("off", "auto")).toBe("off");
    });

    it("changes nothing without a cap, or with a cap of auto", () => {
        expect(resolveToolPermission(read, undefined)).toBe("auto");
        expect(resolveToolPermission(read, undefined, { permissionCap: "auto" })).toBe("auto");
        expect(resolveToolPermission(read, { [read.key]: "ask" }, { permissionCap: "auto" })).toBe("ask");
    });

    it("holds a tool the user set above the cap at the cap, and never raises one", () => {
        expect(resolveToolPermission(read, { [read.key]: "auto" }, { permissionCap: "ask" })).toBe("ask");
        expect(resolveToolPermission(read, { [read.key]: "auto" }, { permissionCap: "off" })).toBe("off");
        expect(resolveToolPermission(read, { [read.key]: "off" }, { permissionCap: "ask" })).toBe("off");
        expect(resolveToolPermission(mcp, { [mcp.key]: "ask" }, { permissionCap: "ask" })).toBe("ask");
    });

    it("does not lift an ask with a grant unless the cap allows auto", () => {
        const timedGrants = { [mcp.key]: NOW + 60_000 };

        expect(resolveToolPermissionWithGrant(mcp, undefined, { now: NOW, permissionCap: "ask", timedGrants })).toEqual({ mode: "ask" });
        expect(resolveToolPermissionWithGrant(mcp, undefined, { now: NOW, permissionCap: "auto", timedGrants })).toEqual({
            mode: "auto",
            timedUntil: NOW + 60_000,
        });
    });

    it("removes device tools under any cap below auto, whatever the user chose", () => {
        expect(resolveToolPermission(device, undefined, { permissionCap: "ask" })).toBe("off");
        expect(resolveToolPermission(device, { [device.key]: "auto" }, { permissionCap: "ask" })).toBe("off");
        expect(resolveToolPermission(device, undefined, { permissionCap: "off" })).toBe("off");
        expect(resolveToolPermission(device, undefined, { permissionCap: "auto" })).toBe("auto");
    });

    it("clamps before the headless rule, so a headless run under an ask cap has no tool it would have to ask for", () => {
        // An auto built-in held at ask cannot pause a run nobody answers: it is removed.
        expect(resolveToolPermission(read, undefined, { headless: true, permissionCap: "ask" })).toBe("off");
        expect(resolveToolPermission(read, undefined, { headless: true })).toBe("auto");
    });

    it("does not let a headless inherited approval through under a cap below auto", () => {
        const inherited = { headless: true, headlessApproved: new Set(["delegateToSubAgent"]) };

        expect(resolveToolPermission(delegate, undefined, inherited)).toBe("auto");
        expect(resolveToolPermission(delegate, undefined, { ...inherited, permissionCap: "ask" })).toBe("off");
    });

    it("runs the quick check only where auto is allowed", async () => {
        const check = vi.fn(async () => true);
        const descriptor = { key: toolPermissionKey("mcp", "get_forecast", "Weather"), source: "mcp" as const, trustId: "srv" };
        const trusted = new Set(["srv"]);
        const tools = () => ({ mcp_Weather__get_forecast: { execute: async () => "ok" } }) as unknown as ToolSet;
        const needsApprovalOf = (cap: "ask" | "auto") => {
            const { tools: built } = applyToolPermissions(tools(), () => descriptor, undefined, {
                lowRiskCheck: check,
                lowRiskTrusted: trusted,
                permissionCap: cap,
            });

            return built.mcp_Weather__get_forecast as unknown as { needsApproval: unknown };
        };

        expect(await (needsApprovalOf("auto").needsApproval as (i: object, o: object) => Promise<boolean>)({}, { messages: [], toolCallId: "c" })).toBe(false);
        expect(check).toHaveBeenCalledOnce();

        expect(needsApprovalOf("ask").needsApproval).toBe(true);
        expect(check).toHaveBeenCalledOnce();
    });
});
