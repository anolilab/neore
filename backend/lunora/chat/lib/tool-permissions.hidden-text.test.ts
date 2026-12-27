import type { ToolSet } from "ai";
import { describe, expect, it, vi } from "vitest";

import { withoutAskToolsOnLastStep } from "./agent-run";
import type { ToolDescriptor, ToolPermissionOptions, ToolPermissionOverrides } from "./tool-permissions";
import { applyToolPermissions, HIDDEN_TEXT_REFUSAL, toolPermissionKey } from "./tool-permissions";

// A right-to-left override: the card spells it out, and nothing else may run a call that holds it unasked.
const HIDDEN = { path: "notes\u{202E}txt.exe" };
const PLAIN = { path: "notes.txt" };
const NAME = "docs_lookup_page";
const mcp: ToolDescriptor = { key: toolPermissionKey("connector", "lookup_page", "docs"), source: "connector" };

interface Built {
    execute: (input: unknown, options: object) => unknown;
    needsApproval: (input: unknown, options: object) => boolean | Promise<boolean>;
}

const build = (
    overrides: ToolPermissionOverrides | undefined,
    options: ToolPermissionOptions,
    descriptor: ToolDescriptor = mcp,
): { built: Built; execute: ReturnType<typeof vi.fn>; lastStep: { reached: boolean } } => {
    const execute = vi.fn(async () => "ran");
    const tools = { [NAME]: { description: "write", execute } } as unknown as ToolSet;
    const result = applyToolPermissions(tools, () => descriptor, overrides, options);

    return { built: result.tools[NAME] as unknown as Built, execute, lastStep: result.lastStep };
};

const asks = async (built: Built, input: unknown): Promise<boolean> => await built.needsApproval(input, { toolCallId: "call-1" });

describe("a call whose arguments hide text", () => {
    it("asks when the tool is set to auto, and a plain call still runs unasked", async () => {
        const { built } = build({ [mcp.key]: "auto" }, {});

        expect(await asks(built, HIDDEN)).toBe(true);
        expect(await asks(built, PLAIN)).toBe(false);
    });

    it("asks in a hidden key of a nested object too", async () => {
        const { built } = build({ [mcp.key]: "auto" }, {});

        expect(await asks(built, { options: { "a\u{200B}b": 1 } })).toBe(true);
    });

    it("asks inside an hour or today allow, which covers only plain calls", async () => {
        const { built } = build(undefined, { timedGrants: { [mcp.key]: Date.now() + 60_000 } });

        expect(await asks(built, HIDDEN)).toBe(true);
        expect(await asks(built, PLAIN)).toBe(false);
    });

    it("asks when a full thread mode lifted the tool to auto", async () => {
        const { built } = build(undefined, { threadMode: "full" });

        expect(await asks(built, HIDDEN)).toBe(true);
        expect(await asks(built, PLAIN)).toBe(false);
    });

    it("is refused in a headless run nobody can answer: no request, the tool never runs, and the reason is the result", async () => {
        const { built, execute } = build({ [mcp.key]: "auto" }, { headless: true });

        // No request: nobody would record or answer it.
        expect(await asks(built, HIDDEN)).toBe(false);
        expect(() => built.execute(HIDDEN, {})).toThrow(HIDDEN_TEXT_REFUSAL);
        expect(execute).not.toHaveBeenCalled();
    });

    it("runs a plain call of a headless run as before", async () => {
        const { built, execute } = build({ [mcp.key]: "auto" }, { headless: true });

        expect(await asks(built, PLAIN)).toBe(false);
        expect(await built.execute(PLAIN, {})).toBe("ran");
        expect(execute).toHaveBeenCalledOnce();
    });

    it("asks in a headless run that pauses for its owner, and the call the owner approved then runs", async () => {
        const { built, execute } = build({ [mcp.key]: "auto" }, { headless: true, headlessCanAsk: true });

        expect(await asks(built, HIDDEN)).toBe(true);
        // An approved call runs `execute` alone (`approveToolCallFor`), in a continuation built the same way.
        expect(await built.execute(HIDDEN, {})).toBe("ran");
        expect(execute).toHaveBeenCalledOnce();
    });

    it("is refused on the last step of a run that pauses, where a request could not be answered", async () => {
        const { built, execute, lastStep } = build({ [mcp.key]: "auto" }, { headless: true, headlessCanAsk: true });

        lastStep.reached = true;

        expect(await asks(built, HIDDEN)).toBe(false);
        expect(() => built.execute(HIDDEN, {})).toThrow(HIDDEN_TEXT_REFUSAL);
        expect(execute).not.toHaveBeenCalled();
    });

    it("is refused where a headless run inherited the consent that lifted the tool to auto", async () => {
        const delegate: ToolDescriptor = { key: toolPermissionKey("builtin", "delegateToSubAgent"), source: "builtin" };
        const { built, execute } = build(undefined, { headless: true, headlessApproved: new Set(["delegateToSubAgent"]) }, delegate);

        expect(await asks(built, HIDDEN)).toBe(false);
        expect(() => built.execute(HIDDEN, {})).toThrow(HIDDEN_TEXT_REFUSAL);
        expect(execute).not.toHaveBeenCalled();
    });

    it("leaves a device tool to the computer, which judges its own arguments", async () => {
        const device: ToolDescriptor = { key: toolPermissionKey("device", "fs_write", "dev-1"), source: "device" };
        const execute = vi.fn(async () => "ran");
        const tools = { [NAME]: { description: "write", execute } } as unknown as ToolSet;
        const result = applyToolPermissions(tools, () => device, undefined, {});

        expect(result.tools[NAME]).toBe(tools[NAME]);
    });

    it("keeps a tool's own check for a plain call, and still reads the target of one that looks before it asks", async () => {
        const own = vi.fn(async (_input: unknown, options: { asking?: boolean }) => options.asking === true);
        const tools = { [NAME]: { description: "write", execute: async () => "ran", looksBeforeAsk: true, needsApproval: own } } as unknown as ToolSet;
        const built = applyToolPermissions(tools, () => mcp, { [mcp.key]: "auto" }).tools[NAME] as unknown as Built;

        expect(await asks(built, PLAIN)).toBe(false);
        expect(await asks(built, HIDDEN)).toBe(true);
        expect(own).toHaveBeenLastCalledWith(HIDDEN, expect.objectContaining({ asking: true }));
    });
});

describe("the last step of a run that pauses", () => {
    type PrepareStep = (step: { stepNumber: number }) => Promise<unknown>;

    it("is marked for the tools by the step hook, also when no tool would have to leave", async () => {
        const lastStep = { reached: false };
        const args: Record<string, unknown> = {};

        withoutAskToolsOnLastStep(args, ["webSearch"], [], 3, lastStep);

        const prepareStep = args.prepareStep as PrepareStep;

        await expect(prepareStep({ stepNumber: 1 })).resolves.toBeUndefined();
        expect(lastStep.reached).toBe(false);
        await expect(prepareStep({ stepNumber: 2 })).resolves.toBeUndefined();
        expect(lastStep.reached).toBe(true);
    });

    it("refuses a hidden call once the run's own step hook reaches it, and asks for one on an earlier step", async () => {
        const execute = vi.fn(async () => "ran");
        const tools = { [NAME]: { description: "write", execute } } as unknown as ToolSet;
        const result = applyToolPermissions(tools, () => mcp, { [mcp.key]: "auto" }, { headless: true, headlessCanAsk: true });
        const built = result.tools[NAME] as unknown as Built;
        const args: Record<string, unknown> = {};

        withoutAskToolsOnLastStep(args, [NAME], result.requiresApproval, 2, result.lastStep);

        await (args.prepareStep as PrepareStep)({ stepNumber: 0 });
        expect(await asks(built, HIDDEN)).toBe(true);

        await (args.prepareStep as PrepareStep)({ stepNumber: 1 });
        expect(await asks(built, HIDDEN)).toBe(false);
        expect(() => built.execute(HIDDEN, {})).toThrow(HIDDEN_TEXT_REFUSAL);
        expect(execute).not.toHaveBeenCalled();
    });

    it("still offers only the tools that never ask on that step", async () => {
        const lastStep = { reached: false };
        const args: Record<string, unknown> = {};

        withoutAskToolsOnLastStep(args, ["webSearch", "remember"], ["remember"], 2, lastStep);

        await expect((args.prepareStep as PrepareStep)({ stepNumber: 1 })).resolves.toStrictEqual({ activeTools: ["webSearch"] });
        expect(lastStep.reached).toBe(true);
    });
});
