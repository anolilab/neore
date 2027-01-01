/**
 * The follow-up tool: it always asks, refuses a call whose text could not be stored as shown, and creates nothing itself unless the
 * chat holds no attached text or web content, the turn is the owner's own, and the run is interactive.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resumedSystemContext } from "../lib/system-context-kinds";
import scheduleFollowUpTool from "./schedule-follow-up";

const TURN = { impersonated: false, promptMessageId: "prompt-1", systemContext: [] };
/** The input schema reads the clock to refuse a past time: `Date` is faked at this instant so no test depends on how slowly it runs. */
const NOW = Date.UTC(2026, 11, 2, 12, 0);
const WHEN = new Date(NOW + 3 * 24 * 60 * 60 * 1000).toISOString();

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
});

afterEach(() => {
    vi.useRealTimers();
});
const REMINDER = { instructions: "Chase the invoice with Acme", kind: "reminder", title: "Invoice", when: WHEN };

const contextWith = (extra: object = {}) => {
    return {
        runMutation: vi.fn(async () => {
            return { status: "created", triggerId: "trigger-1" };
        }),
        runTurn: TURN,
        startedBy: "user-1",
        threadId: "thread-1",
        userId: "user-1",
        ...extra,
    };
};

type Tool = {
    execute: (input: unknown, options: unknown) => Promise<{ reason?: string; status: string }>;
    inputSchema: { safeParse: (input: unknown) => { success: boolean } };
};

/** Runs the approved call as the continuation does (`agent/client/tool-approval.ts`): the tool object with its context, and NO messages. */
const run = (context: unknown, input: unknown = REMINDER) =>
    (scheduleFollowUpTool as unknown as Tool).execute.call({ ...scheduleFollowUpTool, ctx: context }, input, { messages: [], toolCallId: "call-1" });

describe("scheduleFollowUp", () => {
    it("always asks, whatever the input", async () => {
        const own = (scheduleFollowUpTool as unknown as { needsApproval: (input: unknown, options: unknown) => boolean | Promise<boolean> }).needsApproval;

        await expect(
            Promise.resolve(own.call({ ...scheduleFollowUpTool, ctx: contextWith() }, REMINDER, { messages: [], toolCallId: "call-1" })),
        ).resolves.toBe(true);
        await expect(
            Promise.resolve(own.call({ ...scheduleFollowUpTool, ctx: contextWith({ headless: true }) }, {}, { messages: [], toolCallId: "call-2" })),
        ).resolves.toBe(true);
    });

    it("hands the approved call's own input to the one write, with its call id", async () => {
        const context = contextWith();

        await expect(run(context)).resolves.toMatchObject({ status: "created" });
        expect(context.runMutation).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ ...REMINDER, promptMessageId: "prompt-1", threadId: "thread-1", toolCallId: "call-1", userId: "user-1" }),
        );
    });

    it.each([
        ["knowledge-base excerpts, which a collection shared by another member can fill", ["instructions", "knowledge"]],
        ["the notes the assistant wrote from earlier chats", ["instructions", "learned-procedures"]],
        ["those notes with one edited from a sign-in not the owner's own", ["instructions", "learned-procedures-by-others"]],
        ["a memory written from a sign-in not the owner's own", ["instructions", "memories-by-others"]],
        ["the thread's stored instructions, which a former editor of the chat may have written", ["instructions", "thread-instructions"]],
        ["the thread's response language, free text for anyone who could write in it", ["instructions", "thread-language"]],
        ["text an admin wrote while acting as the owner", ["instructions", "personalization-impersonated"]],
        ["a teammate's instructions written by an admin acting as the owner", ["instructions", "teammate-impersonated"]],
        ["a project another member owns, whose context and rule files only that member can edit", ["instructions", "project-shared"]],
        ["a prompt whose pieces were never recorded", ["unrecorded"]],
        // A skill's author is not recorded where the kinds are (`skills` rows hold a client-supplied `source`, and the run is handed only the
        // name, description and slug): the person's own, a marketplace install and an organization's shared skill cannot be told apart.
        ["enabled skills, whose author may be a marketplace or an organization, not the person", ["instructions", "skills"]],
        ["an invoked skill's instructions, whose author may be a marketplace or an organization, not the person", ["instructions", "skill-instructions"]],
        ["an enabled skill and an invoked one beside the person's own memories", ["instructions", "memories", "skills", "skill-instructions"]],
    ])("refuses, creating nothing, when the system prompt holds %s", async (_name, systemContext) => {
        const context = contextWith({ runTurn: { ...TURN, systemContext } });
        const result = await run(context);

        expect(result.status).toBe("refused");
        expect(context.runMutation).not.toHaveBeenCalled();
    });

    it("lets the person's own memories, project, personalization, bot and the request's own instructions through", async () => {
        const context = contextWith({
            runTurn: {
                ...TURN,
                systemContext: ["instructions", "personalization", "memories", "project", "teammate", "request-instructions", "search-mode"],
            },
        });

        await expect(run(context)).resolves.toMatchObject({ status: "created" });
    });

    it("keeps refusing in a continuation: a resumed run keeps every kind its first invocation recorded, even once the skill was switched off", async () => {
        // The first invocation recorded `skills`; by the approval the person has disabled it, so the rebuilt run lists none.
        const resumed = resumedSystemContext(["instructions"], ["instructions", "skills"], true);
        const context = contextWith({ runTurn: { ...TURN, systemContext: resumed } });

        expect(resumed).toContain("skills");
        const refused = await run(context);

        expect(refused.status).toBe("refused");
        expect(context.runMutation).not.toHaveBeenCalled();

        // A snapshot that recorded no kinds is `unrecorded`, which refuses too.
        const unrecorded = await run(contextWith({ runTurn: { ...TURN, systemContext: resumedSystemContext(["instructions"], undefined, true) } }));

        expect(unrecorded.status).toBe("refused");
    });

    it.each([
        ["a run nobody is at", { headless: true }],
        ["a run that recorded no turn", { runTurn: undefined }],
        ["an impersonated session", { runTurn: { ...TURN, impersonated: true } }],
        ["a turn someone else started", { startedBy: "user-2" }],
        ["a turn with no starter named", { startedBy: undefined }],
        ["a run with no chat", { threadId: undefined }],
    ])("refuses, creating nothing, in %s", async (_name, extra) => {
        const context = contextWith(extra);
        const result = await run(context);

        expect(result.status).toBe("refused");
        expect(context.runMutation).not.toHaveBeenCalled();
    });

    it("tells the model a refusal of the write in the person's words, and a failure of the write generically", async () => {
        const { LunoraError } = await import("lunorash/server");
        const rule = contextWith({
            runMutation: vi.fn(async () => {
                throw new LunoraError("BAD_REQUEST", "You can have at most 20 recurring tasks");
            }),
        });
        const broken = contextWith({
            runMutation: vi.fn(async () => {
                throw new Error("D1 exploded with secrets");
            }),
        });

        await expect(run(rule)).resolves.toMatchObject({ reason: "You can have at most 20 recurring tasks", status: "refused" });
        await expect(run(broken)).resolves.toMatchObject({ status: "refused" });
        const failed = await run(broken);

        expect(failed.reason).not.toContain("D1");
    });
});

describe("the input a card may show", () => {
    const accepts = (input: unknown): boolean => (scheduleFollowUpTool as unknown as Tool).inputSchema.safeParse(input).success;
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;

    it("accepts a reminder with an offset time and a recurring task with a schedule in a named zone", () => {
        expect(accepts(REMINDER)).toBe(true);
        expect(accepts({ cron: "0 8 * * 1", instructions: "Summarise last week", kind: "task", timezone: "Europe/Berlin", title: "Weekly" })).toBe(true);
    });

    it.each([
        ["a time with no offset", { ...REMINDER, when: "2099-01-01T09:00:00" }],
        ["a reminder with no time", { ...REMINDER, when: undefined }],
        ["a reminder that also has a schedule", { ...REMINDER, cron: "0 8 * * 1" }],
        ["a time in the past", { ...REMINDER, when: "2020-01-01T09:00:00Z" }],
        ["a task with no schedule", { instructions: "x", kind: "task", title: "t" }],
        ["a task that fires every minute", { cron: "* * * * *", instructions: "x", kind: "task", timezone: "UTC", title: "t" }],
        ["a task that does not say whose clock its schedule is", { cron: "0 8 * * 1", instructions: "x", kind: "task", title: "t" }],
        ["hidden characters in the prompt (the card could not show them)", { ...REMINDER, instructions: "Chase the​ invoice" }],
        ["a secret in the prompt", { ...REMINDER, instructions: `Use ${secret}` }],
        ["a secret in the title", { ...REMINDER, title: secret }],
        ["an empty prompt", { ...REMINDER, instructions: "" }],
        ["a prompt with edge whitespace (it would be stored trimmed)", { ...REMINDER, instructions: " Chase the invoice " }],
        ["an unknown field", { ...REMINDER, model: "gpt" }],
    ])("rejects %s before any card is shown", (_name, input) => {
        expect(accepts(input)).toBe(false);
    });
});
