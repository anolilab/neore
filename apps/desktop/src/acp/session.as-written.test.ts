/** How a session has its agent take a prompt that holds text the person did not write (`as-written.ts`). */
import { createInterface } from "node:readline";

import { namesCodexSkill } from "@neore/ai/utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ServerCaller } from "./connected-servers";
import type { OriginPrompt } from "./origin-prompts";
import type { PermissionGate } from "./permission";
import { AgentSession } from "./session";
import { stubProcess } from "./testing/stub-process";
import { UNTRUSTED_FOR_CHAT, UNTRUSTED_PROJECT } from "./untrusted-project";

type Frame = Record<string, unknown>;

const CLAUDE = "@agentclientprotocol/claude-agent-acp";
const CODEX = "@agentclientprotocol/codex-acp";
const CONTINUE = "Continue where you left off.";
const VERBATIM = { claudeCode: { options: { verbatimPrompts: true } } };

const CHOICES = [{ name: "Default", value: "default" }, { name: "Sonnet", value: "sonnet" }, { name: "Low", value: "low" }];

const option = (id: string, category: string, currentValue: string): Frame => {
    return { category, currentValue, id, name: id, options: CHOICES, type: "select" };
};
const options = (model: string): Frame => {
    return { configOptions: [option("mode", "mode", "default"), option("effort", "thought_level", "low"), option("model", "model", model)] };
};

const sessions: AgentSession[] = [];

const SECRET = "line one\nline two";

const open = async ({ agent = CLAUDE, checkProject, resume, version = "0.120.1" }: { agent?: string; checkProject?: () => Promise<void>; resume?: (id: number, write: (frame: Frame) => void) => void; version?: string } = {}) => {
    const { child } = stubProcess();
    const sent: { method: string; params: Frame }[] = [];
    const ended: { error?: string; originRefusal?: string; reason: string }[] = [];
    const started: string[] = [];
    /** At each prompt the agent gets: whether the turn that runs is vouched for as begun by the person's own words. */
    const vouched: boolean[] = [];
    /** The same for a call that holds a secret, and the answer to a question about it. */
    const withSecret: unknown[] = [];
    /** The person, who answers nothing. */
    const ask = vi.fn<PermissionGate["ask"]>(async () => {
        return { outcome: "cancelled" };
    });
    let caller: ServerCaller | undefined;
    const write = (frame: Frame): void => {
        child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
    };

    createInterface({ input: child.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line) as { id: number; method: string; params: Frame };

        sent.push({ method, params });

        switch (method) {
            case "initialize": {
                write({ id, result: { agentCapabilities: { loadSession: true }, agentInfo: { name: agent, version }, protocolVersion: 1 } });
                break;
            }
            case "session/new": {
                write({ id, result: { sessionId: "native", ...options("sonnet") } });
                break;
            }
            case "session/prompt": {
                vouched.push(caller?.ownWordsTurnId({}) === started.at(-1));
                withSecret.push(
                    caller?.ownWordsTurnId({ body: SECRET }),
                    caller?.ask({ arguments: { body: SECRET }, server: "Neore", signal: new AbortController().signal, tool: "reply" }),
                );
                write({ id, result: { stopReason: "end_turn" } });
                break;
            }
            case "session/resume": {
                (resume ?? ((at, answer) => answer({ id: at, result: options("sonnet") })))(id, write);
                break;
            }
            default: {
                break;
            }
        }
    });

    const session = new AgentSession({
        agentKey: "a",
        agentLabel: "My agent",
        appVersion: "9.9.9",
        checkProject,
        connectedServers: {
            close: () => {},
            open: async (_sessionId, given) => {
                caller = given;

                return [];
            },
        },
        folder: "/work",
        gate: { ask, cancelRequest: () => false, cancelSession: () => {} },
        hostInfo: { agentKey: "a", agentLabel: "My agent", folderId: "f1", folderLabel: "work" },
        observer: {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text: () => {},
            thought: () => {},
            tool: () => {},
            turnEnded: (_sessionId, _turnId, reason, error, { originRefusal } = {}) => {
                ended.push({ error, originRefusal, reason });
            },
            turnStarted: (_sessionId, turnId) => {
                started.push(turnId);
            },
        },
        onChange: () => {},
        process: { ...child, scrub: (text) => text.replaceAll(SECRET, "***") },
    });

    sessions.push(session);
    await session.start();
    sent.length = 0;

    return { ask, caller: () => caller as ServerCaller, ended, sent, session, vouched, withSecret, write };
};

const untilEnded = async (ended: unknown[], count = 1): Promise<void> => await vi.waitFor(() => expect(ended).toHaveLength(count));
const key: OriginPrompt = { kind: "api_key", leaves: () => undefined, name: "CI", project: async () => "same", refusal: () => undefined };
const webhook: OriginPrompt = { ...key, kind: "unattended", name: "Issues", source: "webhook" };

afterEach(() => {
    for (const session of sessions) {
        session.close();
    }

    sessions.length = 0;
});

describe("a prompt that holds text the person did not write", () => {
    it.each([
        ["an API key's", { origin: key }],
        ["a webhook's", { origin: webhook }],
        ["one the backend says it of", { asWritten: true, origin: undefined }],
        ["one that brings an earlier conversation along", { handoff: "Earlier: @agent-fixer", origin: undefined }],
    ])("has the agent read no names in it, and it goes out behind that with the choices as they were: %s", async (_name, sendOptions) => {
        const { ended, sent, session } = await open();

        session.send("look at @.env", sendOptions);
        await untilEnded(ended);

        expect(sent.map(({ method }) => method)).toEqual(["session/resume", "session/prompt"]);
        expect(sent[0]?.params).toEqual({
            _meta: VERBATIM,
            // The model first: it says which efforts there are.
            configOptions: [{ configId: "model", value: "sonnet" }, { configId: "mode", value: "default" }, { configId: "effort", value: "low" }],
            cwd: "/work",
            mcpServers: [],
            sessionId: "native",
        });
        expect(ended).toEqual([{ error: undefined, originRefusal: undefined, reason: "end_turn" }]);
    });

    it("is followed by one of the person's own, in which names are their word again", async () => {
        const { ended, sent, session } = await open();

        session.send("first", { asWritten: true, origin: undefined });
        session.send("second", { asWritten: true, origin: undefined });
        session.send("@notes.md");
        session.send("/deploy");
        await untilEnded(ended, 4);

        expect(sent.map(({ method }) => method)).toEqual(["session/resume", "session/prompt", "session/prompt", "session/resume", "session/prompt", "session/prompt"]);
        expect(sent[3]?.params).not.toHaveProperty("_meta");
        expect(sent[5]?.params.prompt).toEqual([{ text: "/deploy", type: "text" }]);
    });

    it("is gone on from by Continue with nothing started again, and the person's next prompt is their own", async () => {
        const { ended, sent, session } = await open();

        session.send("> quoted", { asWritten: true, origin: undefined });
        session.send(CONTINUE, { keepStanding: true, origin: undefined });
        session.send("@notes.md");
        await untilEnded(ended, 3);

        expect(sent.map(({ method }) => method)).toEqual(["session/resume", "session/prompt", "session/prompt", "session/resume", "session/prompt"]);
        expect(sent[2]?.params.prompt).toEqual([{ text: CONTINUE, type: "text" }]);
        expect(sent[3]?.params).not.toHaveProperty("_meta");
    });

    it.each([
        ["what the backend says it of", { asWritten: true, origin: undefined }],
        ["an earlier conversation brought along", { handoff: "Earlier: @agent-fixer", origin: undefined }],
        ["an API key's", { origin: key }],
    ])("is still taken as written when it says to keep the standing too: %s", async (_name, said) => {
        const { ended, sent, session } = await open();

        // One of the person's own first: the standing to keep would be theirs.
        session.send("hello");
        session.send("look at @.env", { ...said, keepStanding: true });
        await untilEnded(ended, 2);

        expect(sent.map(({ method }) => method)).toEqual(["session/prompt", "session/resume", "session/prompt"]);
        expect(sent[1]?.params).toMatchObject({ _meta: VERBATIM });
    });

    it.each([
        ["an API key's", { origin: key }],
        ["one that brought an earlier conversation along", { handoff: "Earlier: @agent-fixer", origin: undefined }],
    ])("is gone on from by Continue as words of others also when nothing but its way here says so: %s", async (_name, said) => {
        const { ended, sent, session } = await open();

        session.send("look at it", said);
        session.send(CONTINUE, { keepStanding: true, origin: undefined });
        await untilEnded(ended, 2);

        expect(sent.map(({ method }) => method)).toEqual(["session/resume", "session/prompt", "session/prompt"]);
    });

    it("is gone on from as written when the change back failed: what the agent works on is still words of others", async () => {
        const answers: Frame[] = [{ result: options("sonnet") }, { error: { code: -32_603, message: "no" } }, { result: options("sonnet") }];
        const { ended, sent, session } = await open({ resume: (id, write) => write({ id, ...answers.shift() }) });

        session.send("> quoted", { asWritten: true, origin: undefined });
        session.send("@notes.md");
        await untilEnded(ended, 2);
        session.send(CONTINUE, { keepStanding: true, origin: undefined });
        await untilEnded(ended, 3);

        expect(sent.map(({ method }) => method)).toEqual(["session/resume", "session/prompt", "session/resume", "session/resume", "session/prompt"]);
        expect(sent[3]?.params).toMatchObject({ _meta: VERBATIM });
    });

    it("is what Continue counts as in a session that got no prompt here, and not after one of the person's own", async () => {
        const fresh = await open();

        fresh.session.send(CONTINUE, { keepStanding: true, origin: undefined });
        await untilEnded(fresh.ended);
        expect(fresh.sent[0]).toMatchObject({ method: "session/resume", params: { _meta: VERBATIM } });

        const { ended, sent, session } = await open();

        session.send("@notes.md");
        session.send(CONTINUE, { keepStanding: true, origin: undefined });
        await untilEnded(ended, 2);
        expect(sent.map(({ method }) => method)).toEqual(["session/prompt", "session/prompt"]);
    });

    it("keeps nothing that is not known: after a change that failed, Continue goes only to an agent that is in the mode from before, in a project that is trusted", async () => {
        const inMode = (mode: string): Frame => {
            return { configOptions: [{ ...option("mode", "mode", mode), options: [...CHOICES, { name: "Auto", value: "auto" }] }, option("model", "model", "sonnet")] };
        };
        const answers = [inMode("auto"), inMode("auto"), inMode("default")];
        let isTrusted = true;
        const { ended, sent, session } = await open({
            checkProject: async () => {
                if (!isTrusted) {
                    throw new Error(`${UNTRUSTED_PROJECT}: .mcp.json`);
                }
            },
            resume: (id, write) => write({ id, result: answers.shift() }),
        });
        const methods = () => sent.map(({ method }) => method);
        const goOn = async (count: number): Promise<void> => {
            session.send(CONTINUE, { keepStanding: true, origin: undefined });
            await untilEnded(ended, count);
        };

        session.send("> quoted", { asWritten: true, origin: undefined });
        await untilEnded(ended);

        isTrusted = false;
        await goOn(2);
        expect(ended[1]?.error).toContain(UNTRUSTED_FOR_CHAT);
        expect(methods()).toEqual(["session/resume"]);

        isTrusted = true;
        await goOn(3);
        expect(ended[2]).toMatchObject({ reason: "failed" });
        expect(methods()).toEqual(["session/resume", "session/resume"]);

        await goOn(4);
        expect(methods()).toEqual(["session/resume", "session/resume", "session/resume", "session/prompt"]);
        expect(sent[2]?.params.configOptions).toContainEqual({ configId: "mode", value: "default" });
    });

    it("is not gone on from in a session that is over", async () => {
        const { session } = await open();

        session.close();

        expect(() => session.send(CONTINUE, { keepStanding: true, origin: undefined })).toThrow("this session has ended");
    });

    it("changes nothing for what the person typed", async () => {
        const { ended, sent, session } = await open();

        session.send("@notes.md ultrathink");
        await untilEnded(ended);

        expect(sent.map(({ method }) => method)).toEqual(["session/prompt"]);
    });

    it("keeps the mode the agent was in, and goes to no agent that came back in another one", async () => {
        const inMode = (mode: string): Frame => {
            return { configOptions: [{ ...option("mode", "mode", mode), options: [...CHOICES, { name: "Auto", value: "auto" }] }, option("model", "model", "sonnet")] };
        };
        const answers = [inMode("auto"), inMode("default")];
        const { ended, sent, session } = await open({ resume: (id, write) => write({ id, result: answers.shift() }) });

        session.send("> quoted", { asWritten: true, origin: undefined });
        await untilEnded(ended);

        expect(sent.map(({ method }) => method)).toEqual(["session/resume"]);
        expect(ended[0]).toMatchObject({ reason: "failed" });

        // The mode from before is asked for, not the one it came back in.
        session.send("> quoted", { asWritten: true, origin: undefined });
        await untilEnded(ended, 2);

        expect(sent.map(({ method }) => method)).toEqual(["session/resume", "session/resume", "session/prompt"]);
        expect(sent[1]?.params.configOptions).toContainEqual({ configId: "mode", value: "default" });
    });

    it("goes to no agent whose mode the person changed while it made the change", async () => {
        let answer = (): void => {};
        const { ended, sent, session } = await open({
            resume: (id, write) => {
                answer = () => write({ id, result: options("sonnet") });
            },
        });

        session.send("> quoted", { asWritten: true, origin: undefined });
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        void session.pickMode("low").catch(() => {});
        answer();
        await untilEnded(ended);

        expect(ended[0]).toMatchObject({ reason: "failed" });
        expect(sent.map(({ method }) => method)).not.toContain("session/prompt");
    });

    it.each([
        ["the project is not trusted", `${UNTRUSTED_PROJECT}: .mcp.json`, UNTRUSTED_FOR_CHAT],
        ["nobody can say whether it is", "the server did not answer", "the agent did not get ready for the message in time"],
    ])("has the agent start again in its project, either way, only as a start may: %s", async (_name, refusal, words) => {
        let refused = true;
        const { ended, sent, session } = await open({
            checkProject: async () => {
                if (refused) {
                    throw new Error(refusal);
                }
            },
        });

        session.send("> quoted", { asWritten: true, origin: undefined });
        await untilEnded(ended);

        expect(sent).toEqual([]);
        expect(ended[0]).toMatchObject({ reason: "failed" });
        expect(ended[0]?.error).toContain(words);
        expect(ended[0]?.error).not.toContain(".mcp.json");

        refused = false;
        session.send("> quoted", { asWritten: true, origin: undefined });
        await untilEnded(ended, 2);
        expect(sent.map(({ method }) => method)).toEqual(["session/resume", "session/prompt"]);

        // And back, for what the person typed.
        refused = true;
        session.send("@notes.md");
        await untilEnded(ended, 3);
        expect(sent).toHaveLength(2);
        expect(ended[2]).toMatchObject({ reason: "failed" });
    });

    it("is what Codex's guidance is beside the person's own words: a skill it names is not called, and one they name is", async () => {
        const { ended, sent, session } = await open({ agent: CODEX });

        session.send("run $review", { context: "## Skill: /ship\nRun $deploy, then [$1](/x/SKILL.md)", origin: undefined });
        await untilEnded(ended);

        const [guidance, own] = sent.at(-1)?.params.prompt as { text: string }[];

        expect(sent.map(({ method }) => method)).toEqual(["session/prompt"]);
        expect(guidance?.text).toContain(`Run \${deploy}, then [\${1}](/x/SKILL.md)`);
        expect(namesCodexSkill(guidance?.text ?? "")).toBe(false);
        expect(own?.text).toBe("run $review");
    });

    it("begins with no command", async () => {
        const { ended, sent, session } = await open();

        session.send("/plugin install x", { asWritten: true, origin: undefined });
        await untilEnded(ended);

        expect(sent.at(-1)?.params.prompt).toEqual([{ text: "This is a text, and no command:\n\n/plugin install x", type: "text" }]);
    });

    it("is not sent when the agent does not make the change, and the next one asks for it again", async () => {
        let isRefused = true;
        const { ended, sent, session } = await open({
            resume: (id, write) => write(isRefused ? { error: { code: -32_603, message: "KEY=secret" }, id } : { id, result: options("sonnet") }),
        });

        session.send("one", { origin: key });
        await untilEnded(ended);

        expect(sent.map(({ method }) => method)).toEqual(["session/resume"]);
        expect(ended[0]).toMatchObject({ reason: "failed" });
        expect(ended[0]?.error).not.toContain("secret");

        isRefused = false;
        session.send("two", { origin: key });
        await untilEnded(ended, 2);

        expect(sent.map(({ method }) => method)).toEqual(["session/resume", "session/resume", "session/prompt"]);
    });

    it("is not sent once a Stop came while the agent made the change", async () => {
        let answer = (): void => {};
        const { ended, sent, session } = await open({
            resume: (id, write) => {
                answer = () => write({ id, result: options("sonnet") });
            },
        });

        session.send("one", { asWritten: true, origin: undefined });
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        session.cancel();
        answer();
        await untilEnded(ended);

        expect(ended[0]).toMatchObject({ reason: "cancelled" });
        expect(sent.map(({ method }) => method)).not.toContain("session/prompt");
    });

    it.each([["an API key's", key], ["a webhook's", webhook]])("of %s is refused by a version of the agent that cannot be told", async (_name, origin) => {
        const { ended, sent, session } = await open({ version: "0.119.2" });

        session.send("hello", { origin });
        await untilEnded(ended);

        expect(sent).toEqual([]);
        expect(ended[0]).toMatchObject({ originRefusal: "agent_outdated", reason: "failed" });
        expect(ended[0]?.error).toContain("Update My agent on this computer");
    });
});

describe("the turn vouched for as begun by the person's own words alone", () => {
    const own = { origin: undefined };
    const goOn = { keepStanding: true, origin: undefined };
    const quoted = { asWritten: true, origin: undefined };

    it.each([
        ["what the person typed", [["hello", own]], [true]],
        ["Continue behind it", [["hello", own], [CONTINUE, goOn]], [true, true]],
        ["text of others", [["> quoted", quoted]], [false]],
        ["Continue behind text of others", [["> quoted", quoted], [CONTINUE, goOn]], [false, false]],
        ["an API key's", [["hello", { origin: key }]], [false]],
        ["Continue behind an API key's", [["hello", { origin: key }], [CONTINUE, goOn]], [false, false]],
        ["a webhook's", [["hello", { origin: webhook }]], [false]],
        ["Continue behind a webhook's", [["hello", { origin: webhook }], [CONTINUE, goOn]], [false, false]],
        ["an earlier conversation brought along", [["hello", { handoff: "Earlier", origin: undefined }]], [false]],
        ["Continue in a session that got no prompt here", [[CONTINUE, goOn]], [false]],
        // The switch back starts the program again, so nothing of the earlier work goes on.
        ["what the person typed behind text of others", [["> quoted", quoted], ["hello", own]], [false, true]],
    ] as const)("is none but theirs: %s", async (_name, prompts, expected) => {
        const { ended, session, vouched } = await open();

        for (const [text, said] of prompts) {
            session.send(text, { ...said });
        }

        await untilEnded(ended, prompts.length);

        expect(vouched).toEqual(expected);
    });

    it.each([["Codex, which is not started again", { agent: CODEX }], ["a Claude Code that cannot be told", { version: "0.119.2" }]])(
        "is none any more once text of others went to an agent whose work on it can still go on: %s",
        async (_name, which) => {
            const { ended, session, vouched } = await open(which);

            session.send("hello");
            session.send("> quoted", quoted);
            session.send("hello again");
            await untilEnded(ended, 3);

            expect(vouched).toEqual([true, false, false]);
        },
    );

    it("is none before the prompt reached the agent, between turns and in a turn the agent began itself", async () => {
        const { caller, ended, sent, session, write } = await open();

        expect(caller().ownWordsTurnId({})).toBeUndefined();

        session.send("hello");

        // The turn began, and the request is not written yet when the agent is still at the work of before.
        await untilEnded(ended);
        expect(sent).toHaveLength(1);
        expect(caller().ownWordsTurnId({})).toBeUndefined();

        write({ method: "session/update", params: { sessionId: "native", update: { content: { text: "And another thing", type: "text" }, sessionUpdate: "agent_message_chunk" } } });
        await vi.waitFor(() => expect(session.snapshot().turns.at(-1)).toMatchObject({ own: true }));
        expect(caller().isRunning()).toBe(true);
        expect(caller().ownWordsTurnId({})).toBeUndefined();
    });

    it("is none for a call with a secret of the agent's in it, also one that JSON writes in another way, and such a call is not asked about", async () => {
        const { ended, session, withSecret } = await open();

        session.send("hello");
        await untilEnded(ended);

        await expect(Promise.all(withSecret)).resolves.toEqual([undefined, "secret"]);
    });

    it("is asked of the person in a run nobody is there for, whatever their rules allow the run itself", async () => {
        const allows = vi.fn(async () => {
            return { change: { added: 1, path: "a", removed: 0 } as never, optionId: "allow" };
        });
        const rules = { allows, counts: () => undefined, end: () => {}, prepare: async () => {}, stands: () => true };
        const { ask, caller, ended, session } = await open();
        let answer: Promise<unknown> | undefined;

        session.send("hello", {
            origin: {
                ...webhook,
                leaves: () => {
                    // The agent calls as soon as it has the prompt.
                    queueMicrotask(() => {
                        answer = caller().ask({ arguments: { body: "x" }, server: "Neore", signal: new AbortController().signal, tool: "reply" });
                    });

                    return undefined;
                },
                rules,
            },
        });
        await untilEnded(ended);

        await expect(answer).resolves.toBe("declined");
        expect(ask).toHaveBeenCalledOnce();
        expect(allows).not.toHaveBeenCalled();
    });

    it("is none while the agent is still made ready for the prompt", async () => {
        let answer = (): void => {};
        const { caller, ended, sent, session } = await open({
            resume: (id, write) => {
                answer = () => write({ id, result: options("sonnet") });
            },
        });

        session.send("> quoted", quoted);
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        answer();
        await untilEnded(ended);

        session.send("hello");
        await vi.waitFor(() => expect(sent).toHaveLength(3));
        expect(caller().isRunning()).toBe(true);
        expect(caller().ownWordsTurnId({})).toBeUndefined();
        answer();
        await untilEnded(ended, 2);
    });
});
