/**
 * What the suites of Neore's own tools for a coding agent share (`acp/own-tools*.test.ts`): a paired computer with an open chat, signed calls of
 * `POST /hosts/mcp`, and chats to read. The mocks stay in each suite, since `vi.mock` is hoisted there; the modules are imported after them.
 */
import type { Id } from "../lunora/_generated/dataModel";
import { fakes, httpContext, pair, type Paired, registerModules, type Row, run, seedSession, setup, state } from "./gateway-token-fixtures";
import { signedIn } from "./signed-in";

export const ownToolsFixtures = async () => {
    const { signDevicePayload } = await import("../lunora/devices/lib/signing");
    const connectedServers = await import("../lunora/acp/connected-servers");
    const { hostMcpHttpAction } = await import("../lunora/acp/mcp-proxy");
    const { resetFloodGuard, resetOwnerCache } = await import("../lunora/acp/http");
    const { NEORE_TOOLS_KEY } = await import("../lunora/acp/lib/own-tools-key");
    const { createHostStream } = await import("../lunora/chat/streaming/persistent/host");

    const modules = {
        acp_connected_servers: connectedServers,
        acp_own_tools_reads: await import("../lunora/acp/own-tools-reads"),
        acp_own_tools_workers: await import("../lunora/acp/own-tools-workers"),
        acp_secret_requests: await import("../lunora/acp/secret-requests"),
        agent_threads: await import("../lunora/agent/threads"),
        auth_functions: await import("../lunora/auth/functions"),
        auth_organization_policy: await import("../lunora/auth/organization-policy"),
        bots_functions: await import("../lunora/bots/functions"),
        chat_follow_ups: await import("../lunora/chat/follow-ups"),
        chat_sensitive_terms_store: await import("../lunora/chat/sensitive-terms-store"),
        chat_tool_permissions: await import("../lunora/chat/tool-permissions"),
        connectors_store: await import("../lunora/connectors/store"),
        projects_tool_choice: await import("../lunora/projects/tool-choice"),
        source_control_pr_agent: await import("../lunora/source-control/pr-agent"),
        source_control_pr_watch: await import("../lunora/source-control/pr-watch"),
        sub_agents_functions: await import("../lunora/sub-agents/functions"),
    };

    let nonces = 0;

    const post = async (device: Paired, fields: Row, sessionId = "s1") => {
        const payload = JSON.stringify({ check: "mcp", deviceId: device.deviceId, issuedAt: Date.now(), kind: "turn", sessionId, v: 1, ...fields });
        const signature = await signDevicePayload(device.secret, "turn", payload);
        const response = await hostMcpHttpAction(
            httpContext(),
            new Request("https://example.test/hosts/mcp", { body: JSON.stringify({ payload, signature }), method: "POST" }),
        );

        return { json: (await response.json()) as Row, status: response.status };
    };

    const call = async (device: Paired, tool: string, input: Row = {}, fields: Row = {}, sessionId?: string) => {
        nonces += 1;

        return await post(device, { arguments: input, nonce: `n${String(nonces)}`, request: "call", server: "neore", tool, ...fields }, sessionId);
    };

    /** What a tool that ran answered. */
    const output = (answer: { json: Row }): Row => answer.json.result.structuredContent as Row;

    const turnOn = async (allowed = true, userId = state.owner) =>
        await signedIn(state.harness, userId).mutation(connectedServers.setCodingAgentServer as never, { allowed, serverKey: NEORE_TOOLS_KEY } as never);

    /** A chat the person types into (`tags: ["chat"]`), with no rows. */
    const chat = async (fields: Row): Promise<string> =>
        await run(
            async (ctx) => await ctx.db.insert("threads", { status: "active", tags: ["chat"], title: "A chat", updatedAt: 1, userId: state.owner, ...fields }),
        );

    const say = async (threadId: string, order: number, role: "assistant" | "user", text: string, userId = state.owner, extra: Row = {}) =>
        await run(
            async (ctx) =>
                await ctx.db.insert("messages", {
                    message: role === "user" ? { content: text, role } : { content: [{ text, type: "text" }], role },
                    order,
                    status: "success",
                    stepOrder: role === "user" ? 0 : 1,
                    text,
                    threadId,
                    tool: false,
                    ...(role === "user" && { typedText: text }),
                    userId,
                    ...extra,
                }),
        );

    /** A chat that opens with a prompt the owner typed, as every chat the agent may read does. */
    const opened = async (fields: Row, words = "Opening words"): Promise<string> => {
        const id = await chat(fields);

        await say(id, 0, "user", words);

        return id;
    };

    /** A paired computer with an open personal chat and Neore's tools turned on. */
    const ready = async () => {
        const device = await pair(state.owner);
        const { threadId } = await seedSession(device, "s1", { organization: "none" });

        await turnOn();

        return { device, threadId };
    };

    /** A turn of a chat on a computer, by default one the person's own words began. */
    const turn = async (threadId: string, turnId = "t1", over: Row = {}): Promise<string> =>
        await run(
            async (ctx) =>
                await createHostStream(
                    ctx,
                    { hostState: "running", messageId: "m", ownWords: true, threadId: threadId as Id<"threads">, turnId, userId: state.owner, ...over },
                    Date.now(),
                ),
        );

    const listedIds = async (device: Paired): Promise<string[]> =>
        (output(await call(device, "list_chats")).chats as Row[]).map((listed) => listed.id as string);

    /** A fresh database with the modules a call reaches; for `beforeEach`. */
    const reset = async () => {
        await setup();
        await registerModules(modules);
        fakes.jobs.length = 0;
        resetFloodGuard();
        resetOwnerCache();
    };

    return { call, chat, connectedServers, listedIds, opened, output, post, ready, reset, say, turn, turnOn };
};
