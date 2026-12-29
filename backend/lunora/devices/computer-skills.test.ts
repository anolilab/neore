/**
 * "Skills on my computers": who may look, on which computer, what is signed, and what is read back of the computer's answer.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedIn } from "../../test/signed-in";

const { impersonation, sessionFrom } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: null as string | null };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, isAdmin: false, userId: context.auth.userId }
                : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { default: schema } = await import("../schema");
const functions = await import("./functions");
const computerSkills = await import("./computer-skills");
const { signDevicePayload, verifyDevicePayload } = await import("./lib/signing");
const { MIN_COMPUTER_SKILLS_PROTOCOL } = await import("./lib/constants");

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const insertUser = async () =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

const pairedDesktop = async (protocol: null | number = MIN_COMPUTER_SKILLS_PROTOCOL) => {
    const { deviceId, secret } = (await signedIn(harness, ownerId).mutation(
        functions.registerDevice as never,
        { name: "Laptop", platform: "macos" } as never,
    )) as {
        deviceId: string;
        secret: string;
    };
    const payload = JSON.stringify({ deviceId, issuedAt: Date.now(), kind: "manifest", tools: [], v: 1, ...(protocol !== null && { protocol }) });

    await as(ownerId).mutation(
        functions.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return { deviceId, secret };
};

const start = async (args: Record<string, unknown>, userId = ownerId) =>
    (await as(userId).mutation(computerSkills.startComputerSkillsCall as never, args as never)) as { callId: string };
const read = async (callId: string, userId = ownerId) => await as(userId).query(computerSkills.getComputerSkillsCall as never, { callId } as never);
const pending = async (deviceId: string) =>
    (await as(ownerId).query(functions.listPendingDeviceCalls as never, { deviceId } as never)) as { callId: string; envelope: string; signature: string }[];
const answered = async (callId: string, output: string) =>
    await harness.run(async (ctx: any) => await ctx.db.patch("deviceCalls", callId, { output, status: "completed" }));

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    impersonation.by = null;
    harness.close();
});

describe("startComputerSkillsCall", () => {
    it("signs a list call with no thread, and a read that names folders and skills and never a path", async () => {
        const { deviceId, secret } = await pairedDesktop();

        await start({ deviceId });
        await start({ deviceId, skills: [{ folder: "claude", name: "review" }] });

        const calls = await pending(deviceId);
        const envelopes = calls.map((call) => JSON.parse(call.envelope) as Record<string, unknown>);

        await expect(verifyDevicePayload(secret, "call", calls[0]!.envelope, calls[0]!.signature)).resolves.toBe(true);
        expect(envelopes).toMatchObject([
            { input: {}, taintedBy: [], threadTitle: "Skills on my computers", tool: "skills_list" },
            { input: { skills: [{ folder: "claude", name: "review" }] }, tool: "skills_read" },
        ]);
        expect(envelopes[0]).not.toHaveProperty("threadId");
    });

    it("refuses a path, an unknown folder, a repeat, an empty pick and too many", async () => {
        const { deviceId } = await pairedDesktop();
        const pick = (name: string, folder = "claude") => {
            return { folder, name };
        };

        for (const skills of [
            [],
            [pick("../.ssh")],
            [pick("a/b")],
            [pick(".system")],
            [pick("review", "/etc")],
            [pick("a"), pick("a")],
            Array.from({ length: 11 }, (_, index) => pick(`s${String(index)}`)),
        ]) {
            await expect(start({ deviceId, skills }), JSON.stringify(skills)).rejects.toMatchObject({
                code: "VALIDATION_ERROR",
                message: expect.stringContaining("args.skills"),
            });
        }

        await expect(pending(deviceId)).resolves.toEqual([]);
    });

    it("asks nothing of another person's computer, one with an older app, or for an admin acting as the person", async () => {
        const { deviceId } = await pairedDesktop();

        await expect(start({ deviceId }, await insertUser())).rejects.toThrow("Device not found");

        for (const protocol of [null, MIN_COMPUTER_SKILLS_PROTOCOL - 1]) {
            const older = await pairedDesktop(protocol);

            await expect(start({ deviceId: older.deviceId })).rejects.toMatchObject({ data: { code: "DEVICE_OUTDATED" } });
        }

        impersonation.by = "admin";
        await expect(start({ deviceId })).rejects.toThrow("impersonating");
    });
});

describe("getComputerSkillsCall", () => {
    const FINGERPRINT = "a".repeat(64);

    it("gives the known fields of the answer to its owner alone", async () => {
        const { deviceId } = await pairedDesktop();
        const { callId } = await start({ deviceId });
        const skill = {
            folder: "claude",
            name: "review",
            otherFiles: 2,
            path: "~/.claude/skills/review/SKILL.md",
            sha256: FINGERPRINT,
            size: 9,
            status: "found",
        };

        await expect(read(callId)).resolves.toEqual({ status: "pending" });
        await answered(
            callId,
            JSON.stringify({
                skills: [
                    { ...skill, secret: "x" },
                    { folder: "elsewhere", name: "x", status: "found" },
                ],
                unlisted: 3,
            }),
        );
        await expect(read(callId)).resolves.toEqual({ skills: [skill], status: "completed", unlisted: 3 });

        await expect(read(callId, await insertUser())).resolves.toBeNull();
        impersonation.by = "admin";
        await expect(read(callId)).rejects.toThrow("impersonating");
    });

    it("says that an answer it cannot read failed, never that there are no skills", async () => {
        const { deviceId } = await pairedDesktop();
        const { callId } = await start({ deviceId });

        for (const output of ["not json", "[]", JSON.stringify({ skills: [{ name: "x" }] })]) {
            await answered(callId, output);
            await expect(read(callId), output).resolves.toMatchObject({ code: "ANSWER_UNREADABLE", status: "failed" });
        }
    });

    it("hides what a skill call answered from an admin's audit list", async () => {
        const { deviceId } = await pairedDesktop();
        const { callId } = await start({ deviceId });

        await answered(callId, JSON.stringify({ skills: [], unlisted: 0 }));
        impersonation.by = "admin";

        const calls = (await as(ownerId).query(functions.listDeviceCalls as never, {} as never)) as Record<string, unknown>[];

        expect(calls.find((call) => call._id === callId)).not.toHaveProperty("output");
    });
});
