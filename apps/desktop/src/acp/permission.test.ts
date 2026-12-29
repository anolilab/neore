import { describe, expect, it, vi } from "vitest";

import type { PermissionRequest } from "./permission";
import { coreGate, declineGate, describePermission, remoteOptions } from "./permission";

const OPTIONS = [
    { kind: "allow_once", name: "Allow", optionId: "allow" },
    { kind: "allow_always", name: "Always", optionId: "always" },
    { kind: "reject_once", name: "Reject", optionId: "reject" },
];

const request = (toolCall: Record<string, unknown>, options: unknown = OPTIONS): PermissionRequest => {
    return { agentLabel: "Agent", folder: "/work", params: { options, sessionId: "agent-1", toolCall }, scrub: (text) => text, sessionId: "s1" };
};

describe("describing a request", () => {
    it("masks a value before the details are cut, so a value at the cut is not left half readable", () => {
        const secret = "sk-secret-value-123";
        const padding = "p".repeat(64 * 1024 - 60);
        const described = describePermission({ ...request({ rawInput: { note: `${padding}${secret}` }, title: "T" }), scrub: (text) => text.split(secret).join("***") });

        expect(described.details).not.toContain("sk-secret");
    });

    it("reads the tool, target and command, and keeps every detail the agent sent", () => {
        const described = describePermission(
            request({ kind: "execute", locations: [{ line: 3, path: "/work/a.ts" }], rawInput: { command: "npm test" }, title: "Run tests", toolCallId: "c1" }),
        );

        expect(described).toMatchObject({ command: "npm test", detailsComplete: true, folder: "/work", target: "/work/a.ts:3", tool: "Run tests", toolKind: "execute" });
        expect(described.details).toContain("npm test");
        expect(described.options.map((option) => option.optionId)).toEqual(["allow", "always", "reject"]);
    });

    it("finds a command given as an argument list and a target given in the input", () => {
        const described = describePermission(request({ rawInput: { command: ["git", "push"], file_path: "/work/b" }, title: "Push" }));

        expect(described.command).toBe("git push");
        expect(described.target).toBe("/work/b");
    });

    it("has no complete details when the agent sent only a title, or more than it fits", () => {
        expect(describePermission(request({ title: "Do something" })).detailsComplete).toBe(false);
        const big = describePermission(request({ rawInput: { text: "x".repeat(70_000) }, title: "Big" }));

        expect(big.detailsComplete).toBe(false);
        expect(describePermission(request({ content: [{ path: "/work/a", type: "diff" }], title: "Edit" })).detailsComplete).toBe(true);
    });
});

describe("the plan of a request to leave plan mode", () => {
    const planOf = (toolCall: Record<string, unknown>, scrub = (text: string) => text) => describePermission({ ...request(toolCall), scrub }).plan;

    it("is the agent's plan input, with the user's variable values masked", () => {
        const plan = "# Plan\n\n1. Use sk-secret";

        expect(planOf({ kind: "switch_mode", rawInput: { plan }, title: "Ready to code?" }, (text) => text.replaceAll("sk-secret", "***"))).toBe(
            "# Plan\n\n1. Use ***",
        );
    });

    it("is left out of the details, which stay whole for a plan of many pages sent both as input and as text", () => {
        const plan = "A step of the plan.\n".repeat(3000);
        const described = describePermission(
            request({ content: [{ content: { text: plan, type: "text" }, type: "content" }], kind: "switch_mode", rawInput: { model: "x", plan }, title: "Ready?" }),
        );

        expect(described.plan).toBe(plan);
        expect(described.detailsComplete).toBe(true);
        expect(described.details).not.toContain("A step of the plan.");
        expect(described.details).toContain('"model": "x"');
    });

    it("keeps text beside the plan in the details", () => {
        const described = describePermission(
            request({ content: [{ content: { text: "Also delete the backups", type: "text" }, type: "content" }], kind: "switch_mode", rawInput: { plan: "1. Read" } }),
        );

        expect(described.plan).toBe("1. Read");
        expect(described.details).toContain("Also delete the backups");
    });

    it("is the text the agent sent when its input names no plan", () => {
        const text = (value: string) => {
            return { content: { text: value, type: "text" }, type: "content" };
        };

        expect(planOf({ content: [text("First"), { path: "a", type: "diff" }, text("Second")], kind: "switch_mode" })).toBe("First\n\nSecond");
    });

    it("is not claimed for another request, or for one that carries none", () => {
        expect(planOf({ kind: "execute", rawInput: { plan: "free" }, title: "Run" })).toBeUndefined();
        expect(planOf({ kind: "switch_mode", rawInput: { plan: 3 } })).toBeUndefined();
        expect(planOf({ content: [], kind: "switch_mode" })).toBeUndefined();
    });
});

describe("what another device is offered", () => {
    const kinds = (extra: Partial<PermissionRequest>) =>
        remoteOptions(describePermission({ ...request({ rawInput: { command: "npm test" }, title: "Run" }), ...extra })).map((option) => option.kind);

    it("is allow once and decline for a terminal, with its command and working folder, and never an always option", () => {
        const described = describePermission({
            ...request({ kind: "execute", rawInput: { command: "npm test", cwd: "/work/app" }, title: "Run" }),
            localOnly: true,
            terminal: true,
        });

        expect(remoteOptions(described).map((option) => option.kind)).toEqual(["allow_once", "reject_once"]);
        expect(described).toMatchObject({ command: "npm test", folder: "/work", target: "/work/app" });
    });

    it("is the decline alone, for a terminal too, in a session that was handed the conversation since its own did not load", () => {
        const described = describePermission({
            ...request({ kind: "execute", rawInput: { command: "npm test", cwd: "/work/app" }, title: "Run" }),
            isHandedOver: true,
            localOnly: true,
            terminal: true,
        });

        expect(kinds({ isHandedOver: true })).toEqual(["reject_once"]);
        expect(remoteOptions(described).map((option) => option.kind)).toEqual(["reject_once"]);
        // What the core refuses a remote allow by; the window still shows where the command runs.
        expect(described).toMatchObject({ localOnly: true, target: "/work/app", terminal: false });
    });

    it("is the decline alone for any other local-only request, and keeps the usual options for the rest", () => {
        expect(kinds({ localOnly: true })).toEqual(["reject_once"]);
        expect(kinds({})).toEqual(["allow_once", "reject_once"]);
    });
});

describe("a plan that can be accepted in several ways", () => {
    const OFFERED = [
        { kind: "allow_once", name: "Yes, and bypass permissions", optionId: "plan_bypass" },
        { kind: "allow_once", name: "Yes, auto-accept edits", optionId: "plan_accept_edits" },
        { kind: "allow_once", name: "Yes, manually approve edits", optionId: "plan_default" },
        { kind: "reject_once", name: "No", optionId: "no" },
    ];
    const allowsOf = (described: ReturnType<typeof describePermission>) => remoteOptions(described).filter((option) => option.kind === "allow_once");
    const plan = (options: unknown) => request({ kind: "switch_mode", rawInput: { plan: "1. Do it" }, title: "Ready to code?" }, options);

    it.each([OFFERED, OFFERED.toReversed()])("offers what allows least first and never the bypass, here and on another device", (...options) => {
        const described = describePermission(plan(options));

        // The core is given all of them, to judge what the agent sent.
        expect(described.options).toHaveLength(4);
        expect(allowsOf(described).map((option) => option.optionId)).toEqual(["plan_default", "plan_accept_edits"]);
    });

    it("offers no allow when the bypass is the only one", () => {
        const described = describePermission(plan([OFFERED[0], OFFERED[3]]));

        expect(remoteOptions(described).map((option) => option.kind)).toEqual(["reject_once"]);
    });

    it("offers nothing when an option cannot be read, whose id may be another's", () => {
        const described = describePermission(plan([{ name: "Yes, and bypass permissions", optionId: "plan_default" }, OFFERED[2], OFFERED[3]]));

        expect(described.options).toEqual([]);
        expect(remoteOptions(described)).toEqual([]);
    });

    it.each([
        ["accepted", [{ ...OFFERED[0], optionId: "yes" }, { ...OFFERED[2], optionId: "yes" }, OFFERED[3]]],
        ["declined", [{ ...OFFERED[0], optionId: "yes" }, { ...OFFERED[3], optionId: "yes" }]],
    ])("shows the core an id the bypass shares, so a plan is not %s with it", async (_case, options) => {
        const core = {
            acpPermissionAsk: vi.fn(async (_request: string) => JSON.stringify({ optionId: "yes", outcome: "selected" })),
            acpPermissionCancel: vi.fn(() => true),
            acpPermissionCancelSession: vi.fn(),
        };

        await expect(coreGate(core).ask(plan(options))).resolves.toEqual({ outcome: "cancelled" });

        const sent = JSON.parse(core.acpPermissionAsk.mock.calls[0]?.[0] ?? "") as { options: { optionId: string }[] };

        expect(sent.options.filter((option) => option.optionId === "yes")).toHaveLength(2);

        const described = describePermission(plan(options));

        expect(remoteOptions(described)).toEqual([]);
    });

    it("cancels rather than hand the agent a bypass the core should never have answered with", async () => {
        const core = {
            acpPermissionAsk: vi.fn(async () => JSON.stringify({ optionId: "plan_bypass", outcome: "selected" })),
            acpPermissionCancel: vi.fn(() => true),
            acpPermissionCancelSession: vi.fn(),
        };

        await expect(coreGate(core).ask(plan(OFFERED))).resolves.toEqual({ outcome: "cancelled" });
    });
});

describe("an agent that puts a secret in a request", () => {
    it("is scrubbed from every text the user reads, and the option ids stay as sent", () => {
        const scrub = (text: string): string => text.replaceAll("s3cr3t-value", "***");
        const described = describePermission({
            ...request({ content: [{ text: "token s3cr3t-value", type: "content" }], locations: [{ path: "/work/s3cr3t-value" }], rawInput: { command: "curl -H s3cr3t-value" }, title: "Call s3cr3t-value" }, [
                { kind: "allow_once", name: "Allow s3cr3t-value", optionId: "s3cr3t-value" },
            ]),
            scrub,
        });

        expect(JSON.stringify([described.command, described.details, described.target, described.tool, described.options.map((option) => option.name)])).not.toContain("s3cr3t-value");
        expect(described.command).toBe("curl -H ***");
        expect(described.options[0].optionId).toBe("s3cr3t-value");
    });
});

describe("the core gate", () => {
    const gate = (answer: string | Error) => {
        const core = {
            acpPermissionAsk: vi.fn(async (_request: string) => {
                if (answer instanceof Error) {
                    throw answer;
                }

                return answer;
            }),
            acpPermissionCancel: vi.fn(() => true), acpPermissionCancelSession: vi.fn(),
        };

        return { core, gate: coreGate(core) };
    };

    it("passes the described request to the core and returns the option the core chose", async () => {
        const { core, gate: target } = gate("{\"outcome\":\"selected\",\"optionId\":\"allow\"}");

        expect(await target.ask(request({ rawInput: { command: "ls" }, title: "List" }))).toEqual({ optionId: "allow", outcome: "selected" });
        const [[sent]] = core.acpPermissionAsk.mock.calls;

        expect(JSON.parse(sent)).toMatchObject({ sessionId: "s1", tool: "List" });
    });

    it("cancels on an answer the agent did not offer, a malformed one, or a failure", async () => {
        const answers = ["{\"outcome\":\"selected\",\"optionId\":\"invented\"}", "not json", "{\"outcome\":\"selected\"}", new Error("core down")];
        const outcomes = await Promise.all(answers.map((answer) => gate(answer).gate.ask(request({ title: "x" }))));

        expect(outcomes.every((outcome) => outcome.outcome === "cancelled")).toBe(true);
        expect(outcomes).toHaveLength(answers.length);
    });

    it("hands the withdrawal of one request to the core", () => {
        const { core, gate: target } = gate("{\"outcome\":\"cancelled\"}");

        expect(target.cancelRequest("s1", "r1")).toBe(true);
        expect(core.acpPermissionCancel).toHaveBeenCalledWith("s1", "r1");
    });

    it("hands a session cancel to the core", () => {
        const { core, gate: target } = gate("{\"outcome\":\"cancelled\"}");

        target.cancelSession("s1");
        expect(core.acpPermissionCancelSession).toHaveBeenCalledWith("s1");
    });
});

describe("the decline gate", () => {
    it("answers with the agent's reject-once option, or cancels when there is none", async () => {
        expect(await declineGate.ask(request({ title: "x" }))).toEqual({ optionId: "reject", outcome: "selected" });
        expect(await declineGate.ask(request({ title: "x" }, [OPTIONS[0]]))).toEqual({ outcome: "cancelled" });
    });
});
