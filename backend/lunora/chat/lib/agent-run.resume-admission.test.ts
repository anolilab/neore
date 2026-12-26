/**
 * A tool-approval continuation rebuilds its tools with the admission its stream gate
 * gave it, so the knowledge search of an admitted locked chat is not the fail-closed
 * one. Without an admission the rebuilt tools are built as before.
 */
import { describe, expect, it, vi } from "vitest";
import z from "zod/v4";

import { internal } from "../../_generated/internal";
import { LEFT_ORGANIZATION_MESSAGE } from "../../auth/lib/organization-policy";
import { createTool } from "../../agent/client/create-tool";

import { buildAgentTools } from "./agent-tools";
import getAgent from "./get-agent";
import { resumeApprovedRun } from "./agent-run";
import { createAnsweredAskUserTool } from "../tools/ask-user";
import { createAnsweredRequestSecretTool } from "../tools/request-secret";

// The rebuilt tools and the agent are not what this checks: the run stops at the approval lookup.
// The thread's space is not what this file tests: a personal one, so no organization's model list is read.
vi.mock("./policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: null };
        },
        threadPolicySpace: async () => {
            return { organizationId: null };
        },
    };
});
vi.mock("./get-agent", () => {
    return { default: vi.fn() };
});
vi.mock("./agent-tools", () => {
    return {
        buildAgentTools: vi.fn(async () => {
            return { mcpClients: [], mcpLabels: {}, mcpServerNames: [], permissionKeys: {}, tools: {} };
        }),
    };
});

// Each answered tool is a marker, so a test can tell it reached the agent the continuation runs.
vi.mock("../tools/ask-user", () => {
    return {
        createAnsweredAskUserTool: vi.fn(() => {
            return { answered: "askUser" };
        }),
    };
});
vi.mock("../tools/request-secret", () => {
    return {
        createAnsweredRequestSecretTool: vi.fn(() => {
            return { answered: "requestSecret" };
        }),
    };
});

const CONFIG = { autoMediaEnrichment: false, mcpServerNames: [], model: "gpt-4o", searchMode: "chat", toolNames: [] } as never;

/** A context whose approval lookup finds nothing, so the resume stops before the agent runs. */
const ctx = {
    runQuery: vi.fn(async (_reference?: unknown): Promise<unknown> => null),
};

const resume = async (options?: { admittedRun?: boolean }) =>
    await resumeApprovedRun(
        ctx as never,
        { approvalId: "approval-1", approved: true, config: CONFIG, streamId: "stream-1", threadId: "thread-1", userId: "owner-1" },
        options,
    ).catch(() => undefined);

describe(resumeApprovedRun, () => {
    it("builds the rebuilt tools for an admitted continuation, so its knowledge search can read the chat's own files", async () => {
        vi.mocked(buildAgentTools).mockClear();

        await resume({ admittedRun: true });

        expect(buildAgentTools).toHaveBeenCalledWith(ctx, expect.objectContaining({ admittedRun: true, deviceThreadId: "thread-1" }));
    });

    it("tells the rebuilt tools who started the turn, and nothing when the paused run did not record it", async () => {
        for (const impersonated of [true, false, undefined]) {
            vi.mocked(buildAgentTools).mockClear();

            await resumeApprovedRun(ctx as never, {
                approvalId: "approval-1",
                approved: true,
                config: { ...(CONFIG as object), ...(impersonated !== undefined && { impersonated }) } as never,
                streamId: "stream-1",
                threadId: "thread-1",
                userId: "owner-1",
            }).catch(() => undefined);

            expect(buildAgentTools).toHaveBeenCalledWith(ctx, expect.objectContaining({ impersonated }));
        }
    });

    it("builds the rebuilt tools without an admission when none is given, so the fail-closed search stays", async () => {
        vi.mocked(buildAgentTools).mockClear();

        await resume();

        const [, args] = vi.mocked(buildAgentTools).mock.calls[0] as unknown as [unknown, Record<string, unknown>];

        expect(args).not.toHaveProperty("admittedRun");
    });

    it("rebuilds a sub-agent child's tools headless, so no time grant or quick check answers its other ask tools", async () => {
        vi.mocked(buildAgentTools).mockClear();
        // Its bot's mode, then its lead chat's: neither is supervised.
        ctx.runQuery.mockImplementation(async (reference) =>
            (reference as { __lunoraRef?: string }).__lunoraRef === "chat_tool_permissions:getThreadPermissionMode" ? { ceiling: null, mode: null } : null,
        );

        await resumeApprovedRun(ctx as never, {
            approvalId: "approval-1",
            approved: true,
            config: { ...(CONFIG as object), headlessApproved: ["delegateToSubAgent"], subAgentRunId: "run-1" } as never,
            streamId: "stream-1",
            threadId: "thread-1",
            userId: "owner-1",
        }).catch(() => undefined);

        expect(buildAgentTools).toHaveBeenCalledWith(
            ctx,
            expect.objectContaining({ headless: true, headlessApproved: ["delegateToSubAgent"], headlessCanAsk: true }),
        );
    });
});

describe("a sub-agent child's continuation and its right to ask a question", () => {
    const mayQuestion = async (config: Record<string, unknown>): Promise<unknown> => {
        vi.mocked(buildAgentTools).mockClear();

        await resumeApprovedRun(ctx as never, {
            approvalId: "approval-1",
            approved: true,
            config: { ...(CONFIG as object), subAgentRunId: "run-1", ...config } as never,
            streamId: "stream-1",
            threadId: "thread-1",
            userId: "owner-1",
        }).catch(() => undefined);

        const [, args] = vi.mocked(buildAgentTools).mock.calls[0] as unknown as [unknown, Record<string, unknown>];

        return args["headlessMayQuestion"];
    };

    it("is rebuilt able to ask only for a chain the owner's own chat turn started, read from the snapshot", async () => {
        expect(await mayQuestion({})).toBe(true);
        expect(await mayQuestion({ dispatchOrigin: undefined })).toBe(true);
        expect(await mayQuestion({ chainSource: "task:t1", dispatchOrigin: "trigger" })).toBeUndefined();
        expect(await mayQuestion({ chainSource: "trigger:t1", dispatchOrigin: "trigger" })).toBeUndefined();
        expect(await mayQuestion({ chainSource: "eval:e1", dispatchOrigin: "trigger" })).toBeUndefined();
        expect(await mayQuestion({ dispatchOrigin: "messenger" })).toBeUndefined();
        expect(await mayQuestion({ dispatchOrigin: "outside_agent" })).toBeUndefined();
        // Either one alone is enough to refuse: a task's chain with a lead origin, and a lead chain with a dispatch origin.
        expect(await mayQuestion({ chainSource: "task:t1" })).toBeUndefined();
    });
});

describe("a sub-agent child's continuation after its owner left the organization", () => {
    it("is refused before any tool is rebuilt, as a new run would be", async () => {
        vi.mocked(buildAgentTools).mockClear();

        const runQuery = vi.fn(async (reference: unknown) => (reference === internal.auth.organization_policy.isOrganizationMemberQuery ? false : null));
        const failure = await resumeApprovedRun({ runQuery } as never, {
            approvalId: "approval-1",
            approved: true,
            config: { ...(CONFIG as object), organizationId: "org-left", subAgentRunId: "run-1" } as never,
            streamId: "stream-1",
            threadId: "thread-1",
            userId: "owner-1",
        }).catch((error: unknown) => error);

        expect(failure).toMatchObject({ kind: "left-organization", message: LEFT_ORGANIZATION_MESSAGE });
        expect(buildAgentTools).not.toHaveBeenCalled();
    });

    it("still resumes for a member, rebuilding its tools", async () => {
        vi.mocked(buildAgentTools).mockClear();

        const runQuery = vi.fn(async (reference: unknown) => (reference === internal.auth.organization_policy.isOrganizationMemberQuery ? true : null));

        await resumeApprovedRun({ runQuery } as never, {
            approvalId: "approval-1",
            approved: true,
            config: { ...(CONFIG as object), organizationId: "org-a", subAgentRunId: "run-1" } as never,
            streamId: "stream-1",
            threadId: "thread-1",
            userId: "owner-1",
        }).catch(() => undefined);

        expect(buildAgentTools).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: "org-a" }));
    });
});

describe("a headless pause's continuation", () => {
    const resumeWith = async (config: Record<string, unknown>) => {
        const approveToolCall = vi.fn(async () => {
            throw new Error("stop here");
        });

        vi.mocked(getAgent).mockClear();
        vi.mocked(getAgent).mockResolvedValue({ approveToolCall, options: {} } as never);

        const error = await resumeApprovedRun(
            {
                runQuery: vi.fn(async () => {
                    return { toolName: null };
                }),
            } as never,
            {
                approvalId: "approval-1",
                approved: true,
                config: { ...(CONFIG as object), ...config } as never,
                streamId: "stream-1",
                threadId: "thread-1",
                userId: "owner-1",
            },
        ).catch((error_: unknown) => error_);

        return { approveToolCall, error };
    };

    it("runs at most the steps a sub-agent child's run had left, and none once they are spent", async () => {
        await resumeWith({ stepsLeft: 2, subAgentRunId: "run-1" });
        expect(getAgent).toHaveBeenCalledWith("gpt-4o", expect.objectContaining({ maxSteps: 2 }));

        const { approveToolCall, error } = await resumeWith({ stepsLeft: 0, subAgentRunId: "run-1" });

        expect(String(error)).toContain("no steps left");
        expect(getAgent).not.toHaveBeenCalled();
        expect(approveToolCall).not.toHaveBeenCalled();
    });

    it("offers a sub-agent child no ask tool on its last step left, and an interactive continuation every tool", async () => {
        const lastStep = async (config: Record<string, unknown>) => {
            vi.mocked(buildAgentTools).mockResolvedValueOnce({
                mcpClients: [],
                mcpLabels: {},
                mcpServerNames: [],
                permissionKeys: {},
                requiresApproval: ["asks"],
                // A real tool, as every built-in is: it carries a `needsApproval` function, which never asks.
                tools: { asks: { needsApproval: true }, plain: createTool({ description: "Plain", execute: async () => "done", inputSchema: z.object({}) }) },
            } as never);

            const { approveToolCall } = await resumeWith(config);
            const streamArgs = (approveToolCall.mock.calls[0] as unknown[])[3] as {
                prepareStep: (step: { messages: unknown[]; stepNumber: number }) => Promise<{ activeTools?: string[] } | undefined>;
            };

            const prepared = await streamArgs.prepareStep({ messages: [], stepNumber: 0 });

            return prepared?.activeTools;
        };

        expect(await lastStep({ stepsLeft: 1, subAgentRunId: "run-1" })).toStrictEqual(["plain"]);
        expect(await lastStep({ stepsLeft: 1 })).toBeUndefined();
    });

    it("stops a sub-agent child's continuation at its next step once its run is stopped, and only a sub-agent child's", async () => {
        const stopsAfterAStep = async (config: Record<string, unknown>) => {
            const approveToolCall = vi.fn(async () => {
                throw new Error("stop here");
            });

            vi.mocked(getAgent).mockResolvedValue({ approveToolCall, options: {} } as never);

            // The run was stopped (a parent's Stop, `cancelRun`, the reaper): `shouldRunStop` answers yes.
            const runQuery = vi.fn(async (reference: unknown) => (reference === internal.sub_agents.functions.shouldRunStop ? true : { toolName: null }));

            await resumeApprovedRun({ runQuery } as never, {
                approvalId: "approval-1",
                approved: true,
                config: { ...(CONFIG as object), stepsLeft: 3, ...config } as never,
                streamId: "stream-1",
                threadId: "thread-1",
                userId: "owner-1",
            }).catch(() => undefined);

            const { stopWhen } = (approveToolCall.mock.calls[0] as unknown[])[3] as { stopWhen: ((step: { steps: unknown[] }) => Promise<boolean>)[] };
            const verdicts = await Promise.all(stopWhen.map(async (condition) => await condition({ steps: [{}] })));

            return verdicts.includes(true);
        };

        expect(await stopsAfterAStep({ subAgentRunId: "run-1" })).toBe(true);
        expect(await stopsAfterAStep({})).toBe(false);
    });

    it("gives an interactive continuation its full budget, whatever stepsLeft its snapshot holds", async () => {
        const { approveToolCall } = await resumeWith({ stepsLeft: 0 });

        expect(getAgent).toHaveBeenCalledWith("gpt-4o", expect.objectContaining({ maxSteps: 5 }));
        expect(approveToolCall).toHaveBeenCalled();
    });

    it("reads the thread from a fresh-context run's own prompt, not the turns before it", async () => {
        const { approveToolCall } = await resumeWith({ contextFromOrder: 4 });

        expect(approveToolCall).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ contextOptions: { fromOrder: 4 } }),
        );
    });
});

describe("an answer whose tool left the rebuilt set", () => {
    let approveToolCall: ReturnType<typeof vi.fn>;
    let denyToolCall: ReturnType<typeof vi.fn>;

    /**
     * Resumes an approved `toolName` against an empty rebuilt set, which is what an `off` cap gives, and returns the tools
     * the continuation's agent was built with. The agent here is a stub, so the run stops right after it is built; what
     * matters is that the agent received the answered tool, and that the resume was not refused before it.
     */
    const toolsOfResumedAgent = async (toolName: string, extra: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const resumeCtx = {
            runQuery: vi.fn(async () => {
                return { toolName };
            }),
        };

        // Both continuations stop the run once called: which one is called is what an answer decides.
        approveToolCall = vi.fn(async () => {
            throw new Error("stop after approve");
        });
        denyToolCall = vi.fn(async () => {
            throw new Error("stop after deny");
        });
        vi.mocked(getAgent).mockClear();
        vi.mocked(getAgent).mockResolvedValue({ approveToolCall, denyToolCall, options: {} } as never);

        const failure = await resumeApprovedRun(resumeCtx as never, {
            approvalId: "approval-1",
            approved: true,
            config: CONFIG,
            streamId: "stream-1",
            threadId: "thread-1",
            userId: "owner-1",
            ...extra,
        })
            .then(() => undefined)
            .catch((error: unknown) => error);

        // A refusal before the agent (a stale or unanswerable approval) would leave the answer unused.
        expect(failure).not.toMatchObject({ kind: "stale-approval" });
        expect(getAgent).toHaveBeenCalledTimes(1);

        const [, options] = vi.mocked(getAgent).mock.calls[0] as unknown as [string, { tools: Record<string, unknown> }];

        return options.tools;
    };

    it("runs the person's answer to a question as the call's result, rather than recording a denial", async () => {
        const tools = await toolsOfResumedAgent("askUser", { answer: "Blue" });

        expect(createAnsweredAskUserTool).toHaveBeenLastCalledWith("Blue", [], []);
        expect(tools).toMatchObject({ askUser: { answered: "askUser" } });
        expect(approveToolCall).toHaveBeenCalledTimes(1);
        expect(denyToolCall).not.toHaveBeenCalled();
    });

    it("runs the reference to a requested secret as the call's result, rather than recording a denial", async () => {
        const tools = await toolsOfResumedAgent("requestSecret", { answer: "secret-ref-1" });

        expect(createAnsweredRequestSecretTool).toHaveBeenLastCalledWith("secret-ref-1");
        expect(tools).toMatchObject({ requestSecret: { answered: "requestSecret" } });
        expect(approveToolCall).toHaveBeenCalledTimes(1);
        expect(denyToolCall).not.toHaveBeenCalled();
    });
});

describe("an answered question and what the continuation's later steps offer", () => {
    /** The model-facing tool names of each step after resuming an answer, with the rebuilt set as `rebuilt` gave it. */
    const offeredAfterAnswer = async (rebuilt: Record<string, unknown>, stepNumbers = [0, 1]): Promise<(string[] | undefined)[]> => {
        vi.mocked(buildAgentTools).mockResolvedValueOnce({
            mcpClients: [],
            mcpLabels: {},
            mcpServerNames: [],
            permissionKeys: {},
            requiresApproval: [],
            tools: rebuilt,
        } as never);

        const approveToolCall = vi.fn(async () => {
            throw new Error("stop after approve");
        });

        vi.mocked(getAgent).mockClear();
        vi.mocked(getAgent).mockResolvedValue({ approveToolCall, denyToolCall: vi.fn(), options: {} } as never);

        const runQuery = vi.fn(async () => {
            return { toolName: "askUser" };
        });

        await resumeApprovedRun({ runQuery } as never, {
            answer: "Blue",
            approvalId: "approval-1",
            approved: true,
            config: CONFIG,
            streamId: "stream-1",
            threadId: "thread-1",
            userId: "owner-1",
        }).catch(() => undefined);

        // The answer is delivered either way: the agent's tools hold the answered tool.
        const [, options] = vi.mocked(getAgent).mock.calls[0] as unknown as [string, { tools: Record<string, unknown> }];

        expect(options.tools["askUser"]).toStrictEqual({ answered: "askUser" });

        const streamArgs = (approveToolCall.mock.calls[0] as unknown[])[3] as {
            prepareStep?: (step: { messages: unknown[]; stepNumber: number }) => Promise<{ activeTools?: string[] } | undefined>;
        };

        return await Promise.all(
            stepNumbers.map(async (stepNumber) => {
                const prepared = await streamArgs.prepareStep?.({ messages: [], stepNumber });

                return prepared?.activeTools;
            }),
        );
    };

    it("does not offer the question again once the member's setting, the organization's cap or the allowlist took it away", async () => {
        // The rebuilt set holds no `askUser`: the answer still runs, but no step offers the tool the answered copy sits under.
        expect(await offeredAfterAnswer({ plain: { description: "Plain" } })).toStrictEqual([["plain"], ["plain"]]);
        expect(await offeredAfterAnswer({})).toStrictEqual([[], []]);
    });

    it("leaves the question offered while the run's permissions still offer it", async () => {
        const [first, later] = await offeredAfterAnswer({ askUser: { description: "Ask" }, plain: { description: "Plain" } });

        // Nothing narrows the steps: every tool of the agent stays on offer, `askUser` included.
        expect(first).toBeUndefined();
        expect(later).toBeUndefined();
    });
});

describe("the dispatch origin of a resumed run", () => {
    /** Runs a resume far enough to set the origin its tools will dispatch with. */
    const originAfterResume = async (config: Record<string, unknown>) => {
        const resumeCtx: { dispatchOrigin?: string; runQuery: (...args: unknown[]) => Promise<unknown> } = {
            runQuery: vi.fn(async () => {
                return { toolName: null };
            }),
        };

        vi.mocked(getAgent).mockResolvedValue({ options: {} } as never);

        await resumeApprovedRun(resumeCtx as never, {
            approvalId: "approval-1",
            approved: true,
            config: { ...(CONFIG as object), ...config } as never,
            streamId: "stream-1",
            threadId: "thread-1",
            userId: "owner-1",
        }).catch(() => undefined);

        return resumeCtx.dispatchOrigin;
    };

    it("is the lead's when the snapshot names none", async () => {
        expect(await originAfterResume({})).toBe("lead");
    });

    it("stays an outside agent's when the run that paused was one, so its workers' policy still applies", async () => {
        expect(await originAfterResume({ dispatchOrigin: "outside_agent" })).toBe("outside_agent");
    });
});

describe("a continuation of a reply that holds a teammate's message", () => {
    it("asks the owner for every tool of its rebuilt set, and leaves an unlatched one as built", async () => {
        const probe = { execute: async () => "ok" };

        vi.mocked(buildAgentTools).mockResolvedValue({ mcpClients: [], mcpLabels: {}, mcpServerNames: [], permissionKeys: {}, tools: { probe } } as never);

        const asks = async (config: Record<string, unknown>) => {
            vi.mocked(getAgent).mockClear();
            vi.mocked(getAgent).mockRejectedValueOnce(new Error("stop at the agent"));
            const approvalRead = vi.fn(async () => {
                return { toolName: "probe" };
            });

            await resumeApprovedRun({ runQuery: approvalRead } as never, {
                approvalId: "approval-1",
                approved: true,
                config: { ...(CONFIG as object), ...config } as never,
                streamId: "stream-1",
                threadId: "thread-1",
                userId: "owner-1",
            }).catch(() => undefined);

            const [, options] = vi.mocked(getAgent).mock.calls[0] as unknown as [
                string,
                { tools: { probe: { needsApproval?: (input: unknown, options: unknown) => unknown } } },
            ];

            return await options.tools.probe.needsApproval?.({}, { toolCallId: "call" });
        };

        await expect(asks({ teammateSteered: true })).resolves.toBe(true);
        // With the feature flag on an unlatched tool is wrapped too, and answers `false`.
        await expect(asks({})).resolves.toBeFalsy();
    });
});
