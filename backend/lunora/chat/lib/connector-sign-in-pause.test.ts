/**
 * The sign-in pause (`connector-sign-in-pause.ts`): a connector tool that would run unasked asks while its grant says the person
 * must sign in again, a tool that asks anyway keeps its own approval, the model is told "the person has been asked" only when the next
 * call really pauses, and with the rollout flag off nothing changes.
 */
import type { ToolSet } from "ai";
import { describe, expect, it, vi } from "vitest";

import type { SignInTarget } from "./connector-sign-in-pause";
import { CONNECTOR_SIGN_IN_ASKED, signInTargetOf, withConnectorSignInPause } from "./connector-sign-in-pause";
import { GrantSignedOutError } from "./mcp-auth-retry";

const NOTION: SignInTarget = { slug: "notion", source: "connector" };
const HINT = "Reconnect Notion in Settings → Connectors";

interface Options {
    calls?: Record<string, SignInTarget>;
    enabled?: boolean;
    needsApproval?: unknown;
    requiresApproval?: string[];
    signedOut?: boolean | (() => Promise<boolean>);
    target?: SignInTarget;
}

type Wrapped = {
    execute: (input: unknown, options: unknown) => Promise<unknown>;
    needsApproval: (input: unknown, options: { toolCallId: string }) => Promise<boolean>;
};

const build = (options: Options = {}, execute: () => Promise<unknown> = async () => "ran") => {
    const calls = options.calls ?? {};
    const signedOut = options.signedOut ?? false;
    const needsSignIn = typeof signedOut === "function" ? vi.fn(signedOut) : vi.fn(async () => signedOut);
    const enabled = vi.fn(async () => options.enabled ?? true);
    const tools = {
        mcp_Notion__search: { description: "search", execute, ...(options.needsApproval !== undefined && { needsApproval: options.needsApproval }) },
        other: { description: "other", execute: async () => "other" },
    } as unknown as ToolSet;
    const wrapped = withConnectorSignInPause(tools, {
        calls,
        connectorOf: (name) => (name === "mcp_Notion__search" ? { needsSignIn, target: options.target ?? NOTION } : undefined),
        enabled,
        requiresApproval: new Set(options.requiresApproval),
    });

    return { calls, enabled, needsSignIn, tool: wrapped.mcp_Notion__search as unknown as Wrapped, tools: wrapped };
};

describe("withConnectorSignInPause", () => {
    it("lets a call through while the grant is usable", async () => {
        const { calls, tool } = build({ signedOut: false });

        await expect(tool.needsApproval({}, { toolCallId: "c1" })).resolves.toBe(false);
        expect(calls).toStrictEqual({});
    });

    it("asks when the grant needs the person, and records the call with the connector's slug", async () => {
        const { calls, tool } = build({ signedOut: true });

        await expect(tool.needsApproval({}, { toolCallId: "c1" })).resolves.toBe(true);
        expect(calls).toStrictEqual({ c1: NOTION });
    });

    it("asks the same way for a server the person added, recorded by the name it is saved under", async () => {
        const target: SignInTarget = { name: "Our wiki", source: "server" };
        const { calls, tool } = build({ signedOut: true, target });

        await expect(tool.needsApproval({}, { toolCallId: "c1" })).resolves.toBe(true);
        expect(calls).toStrictEqual({ c1: target });
    });

    it("does nothing with the rollout flag off, and reads no grant for it", async () => {
        const { calls, needsSignIn, tool } = build({ enabled: false, signedOut: true });

        await expect(tool.needsApproval({}, { toolCallId: "c1" })).resolves.toBe(false);
        expect(calls).toStrictEqual({});
        expect(needsSignIn).not.toHaveBeenCalled();
    });

    it("asks the flag once for a whole run", async () => {
        const { enabled, tool } = build({ signedOut: true });

        await tool.needsApproval({}, { toolCallId: "c1" });
        await tool.needsApproval({}, { toolCallId: "c2" });
        expect(enabled).toHaveBeenCalledTimes(1);
    });

    it("never pauses on a grant it cannot read", async () => {
        const { calls, tool } = build({
            signedOut: async () => {
                throw new Error("read failed");
            },
        });

        await expect(tool.needsApproval({}, { toolCallId: "c1" })).resolves.toBe(false);
        expect(calls).toStrictEqual({});
    });

    it("leaves a tool that asks anyway alone: its approval is never a sign-in", () => {
        const { tools } = build({ requiresApproval: ["mcp_Notion__search"], signedOut: true });

        expect((tools.mcp_Notion__search as { needsApproval?: unknown }).needsApproval).toBeUndefined();
    });

    it("keeps a tool's own ask, recording no sign-in for it", async () => {
        const { calls, tool } = build({ needsApproval: async () => true, signedOut: true });

        await expect(tool.needsApproval({}, { toolCallId: "c1" })).resolves.toBe(true);
        expect(calls).toStrictEqual({});
    });

    it("leaves every other tool as it was", () => {
        const { tools } = build({ signedOut: true });

        expect((tools.other as { needsApproval?: unknown }).needsApproval).toBeUndefined();
    });
});

describe("the call that was refused mid-run", () => {
    const refused = async (): Promise<never> => {
        throw new GrantSignedOutError(HINT);
    };

    it("is told the person has been asked only when the next call really pauses", async () => {
        const { tool } = build({ signedOut: true }, refused);

        await expect(tool.execute({}, {})).rejects.toThrow(CONNECTOR_SIGN_IN_ASKED);
    });

    it("keeps the hint when the grant does not read as signed out (a transient refresh failure): the next call would not pause", async () => {
        const { tool } = build({ signedOut: false }, refused);

        await expect(tool.execute({}, {})).rejects.toThrow(HINT);
    });

    it("keeps the hint with the flag off", async () => {
        const { tool } = build({ enabled: false, signedOut: true }, refused);

        await expect(tool.execute({}, {})).rejects.toThrow(HINT);
    });

    it("leaves an error that is not a refusal alone, even one that carries the same words", async () => {
        const { tool } = build({ signedOut: true }, async () => {
            throw new Error(HINT);
        });

        await expect(tool.execute({}, {})).rejects.toThrow(HINT);
        await expect(tool.execute({}, {})).rejects.not.toThrow(CONNECTOR_SIGN_IN_ASKED);
    });

    it("passes any other failure through untouched", async () => {
        const { tool } = build({ signedOut: true }, async () => {
            throw new Error("the server is down");
        });

        await expect(tool.execute({}, {})).rejects.toThrow("the server is down");
    });

    it("returns the result of a call that works", async () => {
        const { tool } = build({ signedOut: true });

        await expect(tool.execute({}, {})).resolves.toBe("ran");
    });
});

describe("signInTargetOf", () => {
    it("reads what a request waits for off its row, and nothing off a plain one", () => {
        expect(signInTargetOf({ connectorSignIn: { slug: "notion", source: "connector" } })).toStrictEqual(NOTION);
        expect(signInTargetOf({ serverSignIn: { name: "Our wiki" } })).toStrictEqual({ name: "Our wiki", source: "server" });
        expect(signInTargetOf({})).toBeUndefined();
    });
});
