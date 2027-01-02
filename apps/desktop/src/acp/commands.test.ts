/**
 * The receipt log around a relayed coding-agent command (`commands.ts`): the receipt is on disk before the command is
 * acted on, so a process killed between the claim and the receipt runs the command once when the call comes back,
 * and one killed after the receipt acknowledges it without running it again. "Killed" is a fresh `HostCommands` over the same
 * file, which is all a restart leaves behind.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AcpCommand, Answered, AppliedCall, Held } from "./commands";
import { acceptedWith, COMMIT_INTERRUPTED, HELD, HostCommands, isAcpEnvelope, RESTORE_INTERRUPTED } from "./commands";

/** Set by a test to make the sync of the receipt's folder fail, the last step of a write, after the new receipt has been renamed into place. */
const injected = vi.hoisted(() => {
    return { directorySync: false, refuseTemporary: false, thenRefuseTemporary: false };
});

vi.mock("node:fs/promises", async (importOriginal) => {
    const original = await importOriginal<typeof import("node:fs/promises")>();

    return {
        ...original,
        open: (async (...arguments_: Parameters<typeof original.open>) => {
            if (injected.directorySync && arguments_[1] === "r") {
                // From here on the next write cannot even start: its temporary file is refused.
                injected.refuseTemporary = injected.thenRefuseTemporary;

                throw new Error("EIO");
            }

            if (injected.refuseTemporary && String(arguments_[0]).endsWith(".tmp")) {
                throw new Error("ENOSPC");
            }

            return await original.open(...arguments_);
        }) as typeof original.open,
    };
});

const SEND: AcpCommand = { kind: "send", sessionId: "s1", text: "fix it", turnId: "u1" };

let directory: string;
let receiptFile: string;

/** A core that prepares what the envelope says, and signs by writing the outcome into the payload. */
const fakeCore = (prepared: Record<string, unknown>) => {
    return {
        acpPrepare: (envelope: string): string =>
            JSON.stringify({ expiresAt: Date.now() + 60_000, refusal: null, ...(JSON.parse(envelope) as object), ...prepared }),
        acpSign: (envelope: string, _signature: string, outcome: string): string =>
            JSON.stringify({ payload: JSON.stringify({ callId: (JSON.parse(envelope) as { callId: string }).callId, outcome }), signature: "signed" }),
        // A carried-out commit is signed with its detail, recorded as `detail` beside an `accepted` outcome.
        acpSignDetail: (envelope: string, _signature: string, detail: string): string =>
            JSON.stringify({
                payload: JSON.stringify({ callId: (JSON.parse(envelope) as { callId: string }).callId, detail, outcome: "accepted" }),
                signature: "signed",
            }),
        // A carried-out restore is signed with its closed document, recorded as `list` beside an `accepted` outcome.
        acpSignList: (envelope: string, _signature: string, body: string): string =>
            JSON.stringify({
                payload: JSON.stringify({ callId: (JSON.parse(envelope) as { callId: string }).callId, list: body, outcome: "accepted" }),
                signature: "signed",
            }),
        pairingEpoch: () => 0,
    };
};

const envelopeFor = (callId: string, command: AcpCommand | null = SEND, refusal: string | null = null): string =>
    JSON.stringify({ callId, command, refusal, tool: "acp_send" });

const outcomeOf = (signed: { payload: string }): string => (JSON.parse(signed.payload) as { outcome: string }).outcome;

/** One delivery of a call, and the outcome that came back signed. */
const deliver = async (target: HostCommands, callId: string): Promise<string> => outcomeOf(await target.execute(envelopeFor(callId), "sig"));

const make = (
    applied: AcpCommand[],
    overrides: {
        apply?: (command: AcpCommand, call: AppliedCall) => Answered | Held | Promise<Answered | Held | string> | string;
        file?: string;
        interrupted?: (send: { sessionId: string; threadId: string; turnId: string }) => void;
        lapsed?: (send: { sessionId: string; threadId: string; turnId: string }) => void;
        now?: () => number;
    } = {},
) =>
    new HostCommands({
        apply:
            overrides.apply
            ?? ((command) => {
                applied.push(command);

                return "accepted";
            }),
        core: fakeCore({}),
        interrupted: overrides.interrupted,
        lapsed: overrides.lapsed,
        log: () => undefined,
        now: overrides.now,
        receiptFile: overrides.file ?? receiptFile,
    });

beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "neore-commands-"));
    receiptFile = path.join(directory, "receipts.json");
});

afterEach(() => {
    injected.refuseTemporary = false;
    rmSync(directory, { force: true, recursive: true });
});

describe("a coding-agent command", () => {
    it("tells the applier which server it is for, and nothing for this computer", async () => {
        const calls: AppliedCall[] = [];
        const apply = (_command: AcpCommand, call: AppliedCall): string => {
            calls.push(call);

            return "accepted";
        };
        const forServer = new HostCommands({
            apply,
            core: fakeCore({ deviceId: "srv-1", server: "build-box" }),
            receiptFile,
        });
        const forComputer = new HostCommands({
            apply,
            core: fakeCore({ deviceId: "desk-1", server: null }),
            receiptFile: path.join(directory, "other.json"),
        });

        await forServer.execute(envelopeFor("c-server"), "sig");
        await forComputer.execute(envelopeFor("c-desk"), "sig");

        expect(calls[0]).toMatchObject({ callId: "c-server", deviceId: "srv-1", server: "build-box" });
        expect(calls[1]).toMatchObject({ callId: "c-desk" });
        expect(calls[1]?.deviceId).toBeUndefined();
        expect(calls[1]?.server).toBeUndefined();
    });

    it("is written to the receipt log before it is acted on, then signed accepted", async () => {
        const seen: string[] = [];
        const commands = make([], {
            apply: () => {
                seen.push(readFileSync(receiptFile, "utf8"));

                return "accepted";
            },
        });

        const signed = await commands.execute(envelopeFor("c1"), "sig");

        expect(outcomeOf(signed)).toBe("accepted");
        expect(seen).toHaveLength(1);
        expect(seen[0]).toContain("c1");
    });

    it("runs once when it comes back after the process died before the receipt", async () => {
        const applied: AcpCommand[] = [];

        // A receipt that cannot be written means the command is not acted on and the call is not acknowledged.
        writeFileSync(path.join(directory, "a-file"), "x");
        await expect(make(applied, { file: path.join(directory, "a-file", "receipts.json") }).execute(envelopeFor("c1"), "sig")).rejects.toMatchObject({ code: "ENOTDIR" });
        expect(applied).toEqual([]);

        // The restarted process finds no receipt for it, runs it, and acknowledges any later delivery without running it again.
        const restarted = make(applied);

        expect(await deliver(restarted, "c1")).toBe("accepted");
        expect(applied).toEqual([SEND]);
        expect(await deliver(restarted, "c1")).toBe("accepted");
        expect(applied).toEqual([SEND]);
    });

    it("is acknowledged without running again when the process died after the receipt but before the call completed", async () => {
        const applied: AcpCommand[] = [];

        await make(applied).execute(envelopeFor("c1"), "sig");
        expect(applied).toEqual([SEND]);

        // The page never completed the call, the lease lapsed and the same call came back to a new process.
        const restarted = make(applied);
        const again = await restarted.execute(envelopeFor("c1"), "sig");

        expect(outcomeOf(again)).toBe("accepted");
        expect(applied).toEqual([SEND]);
    });

    it("runs once when it is delivered twice at the same moment", async () => {
        const applied: AcpCommand[] = [];
        const commands = make(applied);
        const [first, second] = await Promise.all([commands.execute(envelopeFor("c1"), "sig"), commands.execute(envelopeFor("c1"), "sig")]);

        expect([outcomeOf(first), outcomeOf(second)]).toEqual(["accepted", "accepted"]);
        expect(applied).toEqual([SEND]);
    });

    it("signs the core's refusal and leaves no receipt, so nothing was acted on", async () => {
        const applied: AcpCommand[] = [];
        const commands = make(applied);
        const signed = await commands.execute(envelopeFor("c1", null, "not approved on this computer"), "sig");

        expect(outcomeOf(signed)).toBe("not approved on this computer");
        expect(applied).toEqual([]);
        expect(() => readFileSync(receiptFile, "utf8")).toThrow();
    });

    it("signs a refusal when the command cannot be carried out, and refuses a delivery that comes back the same way", async () => {
        const applied: AcpCommand[] = [];
        const refusing = make(applied, {
            apply: () => {
                throw new Error("this session is still starting");
            },
        });

        expect(await deliver(refusing, "c1")).toBe("this session is still starting");
        // The call ended refused on the backend. The same envelope must not run later, in this process or after a restart.
        expect(await deliver(refusing, "c1")).toBe("this session is still starting");
        expect(await deliver(make(applied), "c1")).toBe("this session is still starting");
        expect(applied).toEqual([]);
    });

    it("makes a delivery that arrives while the first is being handled wait for its outcome", async () => {
        const applied: AcpCommand[] = [];
        const release: { go?: () => void } = {};
        const commands = make(applied, {
            apply: async (command) => {
                applied.push(command);
                await new Promise<void>((resolve) => {
                    release.go = resolve;
                });

                throw new Error("no such session");
            },
        });
        const first = deliver(commands, "c1");

        await vi.waitFor(() => expect(release.go).toBeDefined());

        const second = deliver(commands, "c1");

        release.go?.();

        // Not "accepted" because a receipt exists: the second sees what the first came to.
        expect(await Promise.all([first, second])).toEqual(["no such session", "no such session"]);
        expect(applied).toHaveLength(1);
    });

    it("forgets a receipt once its envelope is long expired, and keeps the ones still live", async () => {
        const clock = { now: 1_000_000 };
        const commands = make([], { now: () => clock.now });

        await commands.execute(JSON.stringify({ callId: "old", command: SEND, expiresAt: 1_000_000 + 60_000, refusal: null, tool: "acp_send" }), "sig");
        clock.now += 60_000 + 11 * 60_000;
        await commands.execute(JSON.stringify({ callId: "new", command: SEND, expiresAt: clock.now + 60_000, refusal: null, tool: "acp_send" }), "sig");

        const stored = (JSON.parse(readFileSync(receiptFile, "utf8")) as { receipts: [string, number][] }).receipts.map(([callId]) => callId);

        expect(stored).toEqual(["new"]);
    });
});

const START: AcpCommand = {
    agentKey: "claude",
    agentLabel: "Claude",
    folderId: "f1",
    folderLabel: "neore",
    folderPath: "/work/neore",
    kind: "start",
    sessionId: "s1",
    threadId: "t1",
};

/** An envelope as the backend signs it: the tool, the thread and the ids a held send needs. */
const heldEnvelope = (callId: string, command: AcpCommand, expiresAt?: number): string =>
    JSON.stringify({
        callId,
        command,
        expiresAt,
        input:
            command.kind === "send"
                ? { ...command.context !== undefined && { context: command.context }, sessionId: command.sessionId, text: command.text, turnId: command.turnId }
                : { sessionId: "sessionId" in command ? command.sessionId : "" },
        refusal: null,
        threadId: "t1",
        tool: command.kind === "start" ? "acp_start" : "acp_send",
    });

const open = (file = receiptFile): string => readFileSync(file, "utf8");

const INTERRUPTED_REFUSAL = /^interrupted: /u;

/** One delivery of a call whose envelope names its tool, thread and ids, and the outcome that came back signed. */
const deliverHeld = async (target: HostCommands, callId: string, command: AcpCommand, expiresAt?: number): Promise<string> =>
    outcomeOf(await target.execute(heldEnvelope(callId, command, expiresAt), "sig"));

/** An `apply` that never returns: the process died inside it. */
const killedInside = (): Promise<string> =>
    new Promise<string>(() => {
        // Settles never.
    });

describe("a receipt log that cannot be read", () => {
    it.each(["{not json", "{}"])("stops a delivery instead of starting empty for %s", async (content) => {
        writeFileSync(receiptFile, content);

        const applied: AcpCommand[] = [];
        const commands = make(applied);

        await expect(deliver(commands, "c1")).rejects.toThrow("The command receipt log could not be read; coding-agent commands resume once");
        expect(applied).toEqual([]);
    });

    it("sets the unreadable log aside and runs commands again, from an empty log, once its commands have expired", async () => {
        writeFileSync(receiptFile, "{not json");

        let clock = 1_000_000;
        const applied: AcpCommand[] = [];
        const commands = make(applied, { now: () => clock });

        await expect(deliver(commands, "c1")).rejects.toThrow("The command receipt log could not be read; coding-agent commands resume once");
        expect(existsSync(receiptFile)).toBe(false);
        expect(readdirSync(directory).some((name) => name.includes(".unreadable-"))).toBe(true);

        clock += 14 * 60_000;
        await expect(deliver(commands, "c1")).rejects.toThrow("The command receipt log could not be read; coding-agent commands resume once");

        clock += 2 * 60_000;
        expect(await deliver(commands, "c1")).toBe("accepted");
        expect(applied).toEqual([SEND]);
    });

    it("starts empty at once when there is no log yet", async () => {
        const applied: AcpCommand[] = [];
        const fresh = make(applied, { file: path.join(directory, "missing.json") });

        expect(await deliver(fresh, "c2")).toBe("accepted");
        expect(applied).toEqual([SEND]);
    });
});

describe("a command held until its session opens", () => {
    it("is acknowledged with its envelope in the log, and the envelope leaves the log once it has been acted on", async () => {
        const commands = make([], { apply: () => HELD });

        expect(await deliverHeld(commands, "c1", SEND)).toBe("accepted");
        expect(open()).toContain("fix it");

        await commands.finished("c1");

        expect(open()).not.toContain("fix it");
        // Still acknowledged, not run again, when the call comes back.
        expect(await deliverHeld(commands, "c1", SEND)).toBe("accepted");
    });

    it("keeps no envelope for words added to a running turn, which a restart would otherwise replay as a prompt", async () => {
        const steer: AcpCommand = { kind: "send", sessionId: "s1", steerTurnId: "u0", text: "go left", turnId: "u2" };
        const commands = make([], { apply: () => HELD });

        expect(await deliverHeld(commands, "c1", steer)).toBe("accepted");
        // Not held: the log keeps the call's id alone, never the words.
        expect(open()).not.toContain("go left");

        // And a prompt is: the same shape without the key keeps its envelope until it has been acted on.
        expect(await deliverHeld(commands, "c2", SEND)).toBe("accepted");
        expect(open()).toContain("fix it");
    });

    it("acknowledges a steer while the app runs, and refuses its redelivery after a restart, which never applied the words", async () => {
        const steer: AcpCommand = { kind: "send", sessionId: "s1", steerTurnId: "u0", text: "go left", turnId: "u2" };
        const commands = make([], { apply: () => "accepted" });

        expect(await deliverHeld(commands, "c1", steer)).toBe("accepted");
        expect(await deliverHeld(commands, "c1", steer)).toBe("accepted");

        const restarted = make([], { apply: () => "accepted" });

        // Said as the backend reads it: the agent may have the words, so they are not given back.
        expect(await deliverHeld(restarted, "c1", steer)).toMatch(INTERRUPTED_REFUSAL);
    });

    it("tells apply the call's id, thread and expiry, and the pairing it was judged under", async () => {
        const seen: AppliedCall[] = [];
        const core = fakeCore({});
        let pairing = 3;
        const commands = new HostCommands({
            apply: (_command, call) => {
                seen.push(call);

                return "accepted";
            },
            core: {
                ...core,
                acpPrepare: (envelope) => {
                    // Another pairing while the receipt is written.
                    queueMicrotask(() => {
                        pairing = 4;
                    });

                    return core.acpPrepare(envelope);
                },
                pairingEpoch: () => pairing,
            },
            receiptFile,
        });

        await commands.execute(heldEnvelope("c1", SEND, 4_000_000_000_000), "sig");
        expect(seen).toEqual([{ callId: "c1", expiresAt: 4_000_000_000_000, pairingEpoch: 3, threadId: "t1" }]);
    });

    it("drops the envelope as soon as the command was acted on, so a prompt that was sent does not stay on disk", async () => {
        await make([]).execute(heldEnvelope("c1", SEND), "sig");

        expect(open()).not.toContain("fix it");
    });

    it("loses no command when the process dies after the receipt: the next start acts on it once", async () => {
        // The first process writes the receipt and is killed before it acts. The `apply` that never returns stands in for
        // the kill: the receipt is on disk and nothing after it ran, which is all a killed process leaves.
        const killed = make([], { apply: killedInside });

        killed.execute(heldEnvelope("c1", START), "sig");
        await vi.waitFor(() => expect(open()).toContain("acp_start"));

        const applied: AcpCommand[] = [];
        const restarted = make(applied);

        await restarted.recover();
        expect(applied).toEqual([START]);

        // The call comes back as well (its lease lapsed): acknowledged, not run again.
        expect(await deliverHeld(restarted, "c1", START)).toBe("accepted");
        expect(applied).toEqual([START]);

        // And a start after that finds nothing left to do.
        const again: AcpCommand[] = [];

        await make(again).recover();
        expect(again).toEqual([]);
        expect(open()).not.toContain("acp_start");
    });

    it("ends a held message as interrupted, never runs it, when no replayed start will open its session", async () => {
        const killed = make([], { apply: killedInside });

        killed.execute(heldEnvelope("c1", SEND), "sig");
        await vi.waitFor(() => expect(open()).toContain("fix it"));

        const applied: AcpCommand[] = [];
        const interrupted: unknown[] = [];
        const lapsed: unknown[] = [];

        await make(applied, {
            interrupted: (held) => {
                interrupted.push(held);
            },
            lapsed: (held) => {
                lapsed.push(held);
            },
        }).recover();

        expect(applied).toEqual([]);
        expect(lapsed).toEqual([]);
        expect(interrupted).toEqual([{ sessionId: "s1", threadId: "t1", turnId: "u1" }]);
        expect(open()).not.toContain("fix it");
    });

    it("keeps a command that is still held across a restart, until it is acted on", async () => {
        const first = make([], { apply: () => HELD });

        await first.execute(heldEnvelope("c1", START), "sig");

        const calls: string[] = [];
        const second = make([], {
            apply: (_command, call) => {
                calls.push(call.callId);

                return HELD;
            },
        });

        await second.recover();
        await second.recover();
        // Held again by the new process, which replays it each time it starts until it is finished.
        expect(calls).toEqual(["c1", "c1"]);
        await second.finished("c1");

        const third: AcpCommand[] = [];

        await make(third).recover();
        expect(third).toEqual([]);
    });

    it("does not let a replay that fails block the commands that follow", async () => {
        const first = make([], { apply: () => HELD });

        await first.execute(heldEnvelope("c1", START), "sig");

        const logs: string[] = [];
        const applied: AcpCommand[] = [];
        const broken = new HostCommands({
            apply: (command) => {
                applied.push(command);

                return "accepted";
            },
            core: {
                acpPrepare: (envelope: string): string => {
                    if ((JSON.parse(envelope) as { callId: string }).callId === "c1") {
                        throw new Error("core unavailable");
                    }

                    return fakeCore({}).acpPrepare(envelope);
                },
                acpSign: fakeCore({}).acpSign,
                acpSignDetail: fakeCore({}).acpSignDetail,
                acpSignList: fakeCore({}).acpSignList,
                pairingEpoch: fakeCore({}).pairingEpoch,
            },
            log: (message) => {
                logs.push(message);
            },
            receiptFile,
        });

        await broken.recover();
        // The one that could not be checked was dropped; a new call still gets its answer.
        expect(await deliverHeld(broken, "c2", SEND)).toBe("accepted");
        expect(applied).toEqual([SEND]);
        expect(logs.join("\n")).toContain("was not valid any more");
    });

    it("replays a start before the message that waits for its session, whatever order they were received in", async () => {
        const order: string[] = [];
        const first = make([], { apply: () => HELD });

        await first.execute(heldEnvelope("send", SEND), "sig");
        await first.execute(heldEnvelope("start", START), "sig");

        await make([], {
            apply: (command) => {
                order.push(command.kind);

                return "accepted";
            },
        }).recover();
        expect(order).toEqual(["start", "send"]);
    });

    it("checks the envelope with the core again, so consent revoked meanwhile stops a start", async () => {
        const first = make([], { apply: () => HELD });

        await first.execute(heldEnvelope("c1", START), "sig");

        const applied: AcpCommand[] = [];
        const revoking = new HostCommands({
            apply: (command) => {
                applied.push(command);

                return "accepted";
            },
            core: fakeCore({ command: null, refusal: "not approved on this computer" }),
            log: () => undefined,
            receiptFile,
        });

        await revoking.recover();
        expect(applied).toEqual([]);
        expect(await deliverHeld(revoking, "c1", START)).toBe("not approved on this computer");
    });

    it("fails the messages held for a start the core refuses now, and one it refuses itself, with the reason", async () => {
        const first = make([], { apply: () => HELD });

        await first.execute(heldEnvelope("start", START), "sig");
        await first.execute(heldEnvelope("send", SEND), "sig");
        await first.execute(heldEnvelope("start2", { ...START, sessionId: "s2" }), "sig");
        await first.execute(heldEnvelope("other", { ...SEND, sessionId: "s2", turnId: "u2" }), "sig");

        const applied: AcpCommand[] = [];
        const refused: { reason: string; send: unknown }[] = [];
        const revoking = new HostCommands({
            apply: (command) => {
                applied.push(command);

                return "accepted";
            },
            core: {
                acpPrepare: (envelope: string): string => {
                    const { callId } = JSON.parse(envelope) as { callId: string };

                    const refusals: Record<string, string> = { other: "consent revoked", start: "not approved" };
                    const refusal = refusals[callId];

                    return refusal === undefined ? fakeCore({}).acpPrepare(envelope) : fakeCore({ command: null, refusal }).acpPrepare(envelope);
                },
                acpSign: fakeCore({}).acpSign,
                acpSignDetail: fakeCore({}).acpSignDetail,
                acpSignList: fakeCore({}).acpSignList,
                pairingEpoch: fakeCore({}).pairingEpoch,
            },
            log: () => undefined,
            receiptFile,
            refused: (send, reason) => {
                refused.push({ reason, send });
            },
        });

        await revoking.recover();
        expect(applied.map((command) => command.kind)).toEqual(["start"]);
        expect(refused).toContainEqual({ reason: "not approved", send: { sessionId: "s1", threadId: "t1", turnId: "u1" } });
        expect(refused).toContainEqual({ reason: "consent revoked", send: { sessionId: "s2", threadId: "t1", turnId: "u2" } });
        expect(open()).not.toContain("fix it");
    });

    it("asks the core for a message nobody typed before it fails with its start's reason: the agent may have had it", async () => {
        const first = make([], { apply: () => HELD });
        const untyped = (callId: string, command: AcpCommand): string =>
            JSON.stringify({ ...(JSON.parse(heldEnvelope(callId, command)) as Record<string, unknown>), origin: { kind: "unattended" } });
        const envelopes = {
            left: untyped("left", SEND),
            other: untyped("other", { ...SEND, turnId: "u2" } as AcpCommand),
            start: untyped("start", START),
            typed: heldEnvelope("typed", { ...SEND, turnId: "u3" } as AcpCommand),
        };

        for (const envelope of [envelopes.start, envelopes.left, envelopes.other, envelopes.typed]) {
            // eslint-disable-next-line no-await-in-loop -- one after the other, as they arrive
            await first.execute(envelope, "sig");
        }

        // The run of `left` was the last of the day, and its start is refused for it now.
        const refusals: Record<string, string> = { left: "already_sent", other: "unattended_late", start: "unattended_day_full" };
        const refused: { reason: string; send: { turnId: string } }[] = [];
        const again = new HostCommands({
            apply: () => "accepted",
            core: {
                ...fakeCore({}),
                acpPrepare: (envelope: string): string => {
                    const { callId } = JSON.parse(envelope) as { callId: string };

                    return fakeCore({ command: null, refusal: refusals[callId] }).acpPrepare(envelope);
                },
            },
            log: () => undefined,
            receiptFile,
            refused: (sent, reason) => {
                refused.push({ reason, send: sent });
            },
        });

        await again.recover();
        expect(refused.map(({ reason, send }) => [send.turnId, reason])).toEqual([
            ["u1", "already_sent"],
            ["u2", "unattended_day_full"],
            ["u3", "unattended_day_full"],
        ]);
    });

    it("ends a replayed send's turn when apply throws during the replay", async () => {
        const first = make([], { apply: () => HELD });

        await first.execute(heldEnvelope("start", START), "sig");
        await first.execute(heldEnvelope("send", SEND), "sig");

        const refused: { reason: string; send: unknown }[] = [];
        const failing = new HostCommands({
            apply: (command) => {
                if (command.kind === "send") {
                    throw new Error("session gone");
                }

                return "accepted";
            },
            core: fakeCore({}),
            log: () => undefined,
            receiptFile,
            refused: (send, reason) => {
                refused.push({ reason, send });
            },
        });

        await failing.recover();
        expect(refused).toEqual([{ reason: "session gone", send: { sessionId: "s1", threadId: "t1", turnId: "u1" } }]);
    });

    it("does not act on a held command whose envelope has expired, and says so for a message", async () => {
        const clock = { now: 1_000_000 };
        const first = make([], { apply: () => HELD, now: () => clock.now });

        await first.execute(heldEnvelope("c1", SEND, 1_000_000 + 60_000), "sig");
        clock.now += 61_000;

        const applied: AcpCommand[] = [];
        const lapsed: unknown[] = [];

        await make(applied, {
            lapsed: (held) => {
                lapsed.push(held);
            },
            now: () => clock.now,
        }).recover();
        expect(applied).toEqual([]);
        expect(lapsed).toEqual([{ sessionId: "s1", threadId: "t1", turnId: "u1" }]);
        expect(open()).not.toContain("fix it");
    });

    it("makes a delivery wait for the replay, so a call that comes back during it is not acted on twice", async () => {
        const first = make([], { apply: () => HELD });

        await first.execute(heldEnvelope("c1", START), "sig");

        const release: { go?: () => void } = {};
        const applied: AcpCommand[] = [];
        const restarted = make(applied, {
            apply: async (command) => {
                applied.push(command);
                await new Promise<void>((resolve) => {
                    release.go = resolve;
                });

                return "accepted";
            },
        });
        const replay = restarted.recover();

        await vi.waitFor(() => expect(release.go).toBeDefined());

        const delivery = restarted.execute(heldEnvelope("c1", START), "sig");

        release.go?.();
        await replay;
        expect(outcomeOf(await delivery)).toBe("accepted");
        expect(applied).toHaveLength(1);
    });

    it("holds a delivery while the replay still waits for what it was told to wait for", async () => {
        const first = make([], { apply: () => HELD });

        await first.execute(heldEnvelope("c1", START), "sig");

        const gate: { open?: () => void } = {};
        const applied: AcpCommand[] = [];
        const restarted = make(applied);
        const replay = restarted.recover(
            new Promise<void>((resolve) => {
                gate.open = resolve;
            }),
        );
        const delivery = restarted.execute(heldEnvelope("c1", START), "sig");

        await new Promise<void>((resolve) => {
            // repo-rule-disable-next-line real-delay-in-test -- nothing is applied, and only a short wait can show that nothing happens
            setTimeout(resolve, 20);
        });
        expect(applied).toEqual([]);
        gate.open?.();
        await replay;
        await delivery;
        expect(applied).toHaveLength(1);
    });

    it("does not replay a cancel or an answer: the turn or request they belong to did not survive", async () => {
        const first = make([], {
            apply: killedInside,
        });

        first.execute(JSON.stringify({ callId: "c1", command: { kind: "cancel", sessionId: "s1", turnId: "u1" }, refusal: null, tool: "acp_cancel" }), "sig");
        await vi.waitFor(() => expect(open()).toContain("c1"));

        const applied: AcpCommand[] = [];

        await make(applied).recover();
        expect(applied).toEqual([]);
    });
});

describe("a send with account guidance", () => {
    const GUIDED: AcpCommand = { ...SEND, context: "GUIDANCE-TEXT" };

    /** The same signed call delivered again after the switch went off: the core now answers `context_off` for it. */
    const redelivered = async (target: HostCommands, callId: string): Promise<string> =>
        outcomeOf(await target.execute(envelopeFor(callId, null, "context_off"), "sig"));

    it("keeps the guidance in the log only while the send is held, and the typed text with it, never after it was acted on", async () => {
        const held = make([], { apply: () => HELD });

        await deliverHeld(held, "c1", GUIDED);
        // The signed envelope is the only copy, and a replay after a restart needs it whole.
        expect(open()).toContain("GUIDANCE-TEXT");
        expect(open()).toContain("fix it");

        await held.finished("c1");

        expect(open()).not.toContain("GUIDANCE-TEXT");
        expect(open()).not.toContain("fix it");

        // A send for an open session is acted on at once: its log entry loses the envelope in the same step.
        const applied: AcpCommand[] = [];

        await deliverHeld(make(applied), "c2", GUIDED);
        expect(applied).toEqual([GUIDED]);
        expect(open()).not.toContain("GUIDANCE-TEXT");
        expect(open()).toContain("c2");
    });

    it("throws a failed write when a held send is revoked, and not when it is finished in the usual way", async () => {
        const commands = make([], { apply: () => HELD });

        await deliverHeld(commands, "c1", GUIDED);
        await deliverHeld(commands, "c2", GUIDED);
        // The log cannot be written any more: its temporary file is refused.
        injected.refuseTemporary = true;

        await expect(commands.finished("c1", true)).rejects.toThrow("ENOSPC");
        await expect(commands.finished("c2")).resolves.toBeUndefined();

        // The envelope is out of memory either way, so the next write that works takes it out of the log for good.
        injected.refuseTemporary = false;
        await deliverHeld(commands, "c3", { ...SEND, turnId: "u3" });
        expect(open()).not.toContain("GUIDANCE-TEXT");
    });

    it("keeps a revocation whose write failed as pending until a write succeeds, and says so while it is", async () => {
        const commands = make([], { apply: () => HELD });

        await deliverHeld(commands, "c1", GUIDED);
        expect(commands.revocationsPending).toBe(false);

        injected.refuseTemporary = true;
        await expect(commands.finished("c1", true)).rejects.toThrow("ENOSPC");
        expect(commands.revocationsPending).toBe(true);
        // Another try while the log still cannot be written says so again, and the revocation stays pending.
        await expect(commands.settleRevocations()).rejects.toThrow("ENOSPC");
        expect(commands.revocationsPending).toBe(true);
        expect(open()).toContain("GUIDANCE-TEXT");

        injected.refuseTemporary = false;
        await commands.settleRevocations();
        expect(commands.revocationsPending).toBe(false);
        expect(open()).not.toContain("GUIDANCE-TEXT");
        // Nothing is left to settle: the call is a no-op, and the send is still acknowledged, not run, when it is delivered again.
        await commands.settleRevocations();
        expect(await deliverHeld(commands, "c1", GUIDED)).toBe("accepted");
    });

    it("marks a revocation pending before its write starts, and not pending once it is written", async () => {
        const commands = make([], { apply: () => HELD });

        await deliverHeld(commands, "c1", GUIDED);

        const writing = commands.finished("c1", true);

        // Not awaited yet: a check made while the write is under way must see it.
        expect(commands.revocationsPending).toBe(true);
        await writing;
        expect(commands.revocationsPending).toBe(false);
    });

    it("tells the applier the guidance epoch the core prepared the call under", async () => {
        const seen: (number | undefined)[] = [];
        const commands = new HostCommands({
            apply: (_command, call) => {
                seen.push(call.guidanceEpoch);

                return "accepted";
            },
            core: fakeCore({ guidanceEpoch: 7 }),
            log: () => undefined,
            receiptFile,
        });

        await deliverHeld(commands, "c1", GUIDED);
        // A core that says nothing leaves it out.
        await make([], { file: path.join(directory, "other.json") }).execute(envelopeFor("c2"), "sig");
        expect(seen).toEqual([7]);
    });

    it("answers a send that was accepted and is held from its receipt when it is delivered again after the switch went off", async () => {
        const applied: AcpCommand[] = [];
        const commands = make(applied, { apply: () => HELD });

        expect(await deliverHeld(commands, "c1", GUIDED)).toBe("accepted");

        // The core now answers a fresh `context_off` for the same signed call.
        expect(await redelivered(commands, "c1")).toBe("accepted");
        expect(open()).toContain("GUIDANCE-TEXT");
    });

    it("answers a send that is still being acted on with that outcome, not with the fresh refusal", async () => {
        const release: { go?: () => void } = {};
        let applying!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
        const isApplying = new Promise<void>((resolve) => {
            applying = resolve;
        });
        const commands = make([], {
            apply: async () => {
                applying();
                await new Promise<void>((resolve) => {
                    release.go = resolve;
                });

                return "accepted";
            },
        });
        const first = deliverHeld(commands, "c1", GUIDED);

        // The stub says when it is running: no polling for it.
        await isApplying;

        const second = redelivered(commands, "c1");

        release.go?.();
        expect(await Promise.all([first, second])).toEqual(["accepted", "accepted"]);
    });

    it("answers a send that was carried out, and one that was refused, as it did the first time", async () => {
        const commands = make([]);

        expect(await deliverHeld(commands, "done", GUIDED)).toBe("accepted");
        expect(await redelivered(commands, "done")).toBe("accepted");

        const refusing = make([], {
            apply: () => {
                throw new Error("this session has ended");
            },
        });

        expect(await deliverHeld(refusing, "no", GUIDED)).toBe("this session has ended");
        expect(await redelivered(refusing, "no")).toBe("this session has ended");
    });

    it("refuses a new send with the core's reason, and leaves no receipt, while the switch is off", async () => {
        const applied: AcpCommand[] = [];
        const signed = await make(applied).execute(envelopeFor("fresh", null, "context_off"), "sig");

        expect(outcomeOf(signed)).toBe("context_off");
        expect(applied).toEqual([]);
        expect(() => readFileSync(receiptFile, "utf8")).toThrow();
    });

    it("fails a held send after a restart with the core's reason when the switch went off meanwhile, and drops its envelope", async () => {
        await make([], { apply: () => HELD }).execute(heldEnvelope("start", START), "sig");
        await make([], { apply: () => HELD }).execute(heldEnvelope("send", GUIDED), "sig");

        const applied: AcpCommand[] = [];
        const refused: { reason: string; send: unknown }[] = [];
        const restarted = new HostCommands({
            apply: (command) => {
                applied.push(command);

                return "accepted";
            },
            core: {
                acpPrepare: (envelope: string): string => {
                    const { callId } = JSON.parse(envelope) as { callId: string };

                    return callId === "send" ? fakeCore({ command: null, refusal: "context_off" }).acpPrepare(envelope) : fakeCore({}).acpPrepare(envelope);
                },
                acpSign: fakeCore({}).acpSign,
                acpSignDetail: fakeCore({}).acpSignDetail,
                acpSignList: fakeCore({}).acpSignList,
                pairingEpoch: fakeCore({}).pairingEpoch,
            },
            log: () => undefined,
            receiptFile,
            refused: (send, reason) => {
                refused.push({ reason, send });
            },
        });

        await restarted.recover();
        expect(applied.map((command) => command.kind)).toEqual(["start"]);
        expect(refused).toEqual([{ reason: "context_off", send: { sessionId: "s1", threadId: "t1", turnId: "u1" } }]);
        expect(open()).not.toContain("GUIDANCE-TEXT");
    });

    it("does not take a log that could not be read at the start for a checked one, and checks it again before guidance can be switched on", async () => {
        await make([], { apply: () => HELD }).execute(heldEnvelope("start", START), "sig");
        await make([], { apply: () => HELD }).execute(heldEnvelope("send", GUIDED), "sig");

        const refused: unknown[] = [];
        const restarted = new HostCommands({
            apply: () => "accepted",
            core: {
                acpPrepare: (envelope: string): string => {
                    const { callId } = JSON.parse(envelope) as { callId: string };

                    return callId === "send" ? fakeCore({ command: null, refusal: "context_off" }).acpPrepare(envelope) : fakeCore({}).acpPrepare(envelope);
                },
                acpSign: fakeCore({}).acpSign,
                acpSignDetail: fakeCore({}).acpSignDetail,
                acpSignList: fakeCore({}).acpSignList,
                pairingEpoch: fakeCore({}).pairingEpoch,
            },
            log: () => undefined,
            receiptFile,
            refused: (send) => {
                refused.push(send);
            },
        });

        // The log is there but cannot be read at the start (a folder in its place): the recovery settles, having checked nothing.
        renameSync(receiptFile, `${receiptFile}.kept`);
        mkdirSync(receiptFile);
        await restarted.recover();
        await expect(restarted.verifyLog()).rejects.toThrow("could not be checked");
        expect(refused).toEqual([]);

        // A later read works: what it held is dealt with, and the guided envelope is out of the file, before this resolves.
        rmSync(receiptFile, { recursive: true });
        renameSync(`${receiptFile}.kept`, receiptFile);
        await restarted.verifyLog();
        expect(refused).toHaveLength(1);
        expect(open()).not.toContain("GUIDANCE-TEXT");
        // Checked once, not again on every call.
        await restarted.verifyLog();
        expect(refused).toHaveLength(1);
    });

    it("keeps the refusal of a held send after a restart pending when the log cannot be written, so switching guidance on waits for it", async () => {
        await make([], { apply: () => HELD }).execute(heldEnvelope("start", START), "sig");
        await make([], { apply: () => HELD }).execute(heldEnvelope("send", GUIDED), "sig");

        const restarted = new HostCommands({
            apply: () => "accepted",
            core: {
                acpPrepare: (envelope: string): string => {
                    const { callId } = JSON.parse(envelope) as { callId: string };

                    return callId === "send" ? fakeCore({ command: null, refusal: "context_off" }).acpPrepare(envelope) : fakeCore({}).acpPrepare(envelope);
                },
                acpSign: fakeCore({}).acpSign,
                acpSignDetail: fakeCore({}).acpSignDetail,
                acpSignList: fakeCore({}).acpSignList,
                pairingEpoch: fakeCore({}).pairingEpoch,
            },
            log: () => undefined,
            receiptFile,
            refused: () => undefined,
        });

        // The log cannot be written while the restart refuses the send: the replay goes on, and the envelope is still on disk.
        injected.refuseTemporary = true;
        await restarted.recover();
        expect(open()).toContain("GUIDANCE-TEXT");
        expect(restarted.revocationsPending).toBe(true);
        await expect(restarted.settleRevocations()).rejects.toThrow("ENOSPC");

        injected.refuseTemporary = false;
        await restarted.settleRevocations();
        expect(restarted.revocationsPending).toBe(false);
        expect(open()).not.toContain("GUIDANCE-TEXT");
    });
});

describe("an option change", () => {
    const CHANGE: AcpCommand = { kind: "setConfig", optionId: "model", sessionId: "s1", valueId: "deep" };
    const change = (callId: string): string => JSON.stringify({ callId, command: CHANGE, refusal: null, tool: "acp_set_config" });

    it("is acted on once and signed accepted, and a redelivery is acknowledged without a second change", async () => {
        const applied: AcpCommand[] = [];
        const commands = make(applied);

        const first = await commands.execute(change("c1"), "sig");
        const again = await commands.execute(change("c1"), "sig");

        expect(outcomeOf(first)).toBe("accepted");
        expect(outcomeOf(again)).toBe("accepted");
        expect(applied).toEqual([CHANGE]);
    });

    it("is signed with the reason the session gave when it could not be made, and refused the same way again", async () => {
        let attempts = 0;
        const commands = make([], {
            apply: () => {
                attempts += 1;

                throw new Error("the agent does not offer that choice");
            },
        });

        const first = await commands.execute(change("c2"), "sig");
        const again = await commands.execute(change("c2"), "sig");

        expect(outcomeOf(first)).toBe("the agent does not offer that choice");
        expect(outcomeOf(again)).toBe("the agent does not offer that choice");
        expect(attempts).toBe(1);
    });

    it("waits for the agent's answer before it is signed", async () => {
        let answer: (outcome: string) => void = () => {};
        // Set once `apply` has installed its answer callback: the receipt being readable does not mean that yet.
        let waiting = false;
        const commands = make([], {
            apply: async () =>
                await new Promise<string>((resolve) => {
                    answer = resolve;
                    waiting = true;
                }),
        });
        const delivery = commands.execute(change("c3"), "sig");

        await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 20_000 });
        answer("accepted");
        expect(outcomeOf(await delivery)).toBe("accepted");
    });

    it("is refused, not acknowledged, when it comes back after the app went down before the agent answered", async () => {
        const first = make([], { apply: killedInside });

        first.execute(change("c5"), "sig");
        await vi.waitFor(() => expect(open()).toContain("c5"), { timeout: 20_000 });

        const applied: AcpCommand[] = [];
        const again = await make(applied).execute(change("c5"), "sig");

        expect(outcomeOf(again)).toBe("the app restarted before the agent answered, so the change may or may not have been made");
        expect(applied).toEqual([]);
    });

    it("is not replayed after a restart: it names the option as the person saw it", async () => {
        const first = make([], { apply: killedInside });

        first.execute(change("c4"), "sig");
        await vi.waitFor(() => expect(open()).toContain("c4"), { timeout: 20_000 });

        const applied: AcpCommand[] = [];

        await make(applied).recover();
        expect(applied).toEqual([]);
    });
});

describe("a clone", () => {
    const CLONE: AcpCommand = { directory: "neore", folderId: "f1", folderLabel: "neore", folderPath: "/home/me/work", kind: "clone", url: "https://github.com/anolilab/neore.git" };
    const clone = (callId: string): string => JSON.stringify({ callId, command: CLONE, refusal: null, tool: "acp_clone" });

    it("is acted on once, signed with the reason when git failed, and refused the same way on a redelivery", async () => {
        let attempts = 0;
        const commands = make([], {
            apply: () => {
                attempts += 1;

                throw new Error("git could not clone the repository: not found");
            },
        });

        const first = await commands.execute(clone("k1"), "sig");
        const again = await commands.execute(clone("k1"), "sig");

        expect(outcomeOf(first)).toBe("git could not clone the repository: not found");
        expect(outcomeOf(again)).toBe("git could not clone the repository: not found");
        expect(attempts).toBe(1);
    });

    it("is refused, not acknowledged, when it comes back after the app went down mid-clone, and is not replayed", async () => {
        const first = make([], { apply: killedInside });

        first.execute(clone("k2"), "sig");
        await vi.waitFor(() => expect(open()).toContain("k2"), { timeout: 20_000 });

        const applied: AcpCommand[] = [];
        const restarted = make(applied);

        await restarted.recover();
        const again = await restarted.execute(clone("k2"), "sig");

        expect(outcomeOf(again)).toBe("the app restarted before the clone finished, so the folder may or may not be there");
        expect(applied).toEqual([]);
    });
});

describe("a commit", () => {
    const COMMIT: AcpCommand = { folderId: "f1", folderLabel: "neore", folderPath: "/home/me/work", kind: "commit", message: "fix: a", paths: ["a.txt"] };
    const commit = (callId: string): string => JSON.stringify({ callId, command: COMMIT, refusal: null, tool: "acp_commit" });
    const detailOf = (signed: { payload: string }): string | undefined => (JSON.parse(signed.payload) as { detail?: string }).detail;
    const LINE = "feature\tabc123\thttps://github.com/acme/app.git";

    it("is signed with the detail it made, and a redelivery after a lost answer signs the same detail without acting again", async () => {
        let attempts = 0;
        const commands = make([], {
            apply: () => {
                attempts += 1;

                return acceptedWith(LINE);
            },
        });

        const first = await commands.execute(commit("m1"), "sig");
        const again = await commands.execute(commit("m1"), "sig");

        expect(outcomeOf(first)).toBe("accepted");
        expect(detailOf(first)).toBe(LINE);
        expect(detailOf(again)).toBe(LINE);
        expect(attempts).toBe(1);
    });

    it("keeps the detail across a restart, so a late redelivery still carries it", async () => {
        const first = make([], { apply: () => acceptedWith(LINE) });

        await first.execute(commit("m2"), "sig");

        const restarted = make([]);

        await restarted.recover();

        const late = await restarted.execute(commit("m2"), "sig");

        expect(detailOf(late)).toBe(LINE);
    });

    it("is signed with the phrase when it was refused, and refused the same way on a redelivery", async () => {
        let attempts = 0;
        const commands = make([], {
            apply: () => {
                attempts += 1;

                throw new Error("this is the default branch; start a branch for this work first");
            },
        });

        const first = await commands.execute(commit("m3"), "sig");
        const again = await commands.execute(commit("m3"), "sig");

        expect(outcomeOf(first)).toBe("this is the default branch; start a branch for this work first");
        expect(detailOf(first)).toBeUndefined();
        expect(outcomeOf(again)).toBe(outcomeOf(first));
        expect(attempts).toBe(1);
    });

    it("is refused, not acknowledged, when it comes back after the app went down mid-commit, and is not replayed", async () => {
        const first = make([], { apply: killedInside });

        first.execute(commit("m4"), "sig");
        await vi.waitFor(() => expect(open()).toContain("m4"), { timeout: 20_000 });

        const applied: AcpCommand[] = [];
        const restarted = make(applied);

        await restarted.recover();

        const again = await restarted.execute(commit("m4"), "sig");

        expect(outcomeOf(again)).toBe(COMMIT_INTERRUPTED);
        expect(applied).toEqual([]);
    });
});

describe("a restore", () => {
    const RESTORE: AcpCommand = {
        checkpointId: `ckpt_${"c".repeat(40)}`,
        dryRun: true,
        folderId: "f1",
        folderLabel: "neore",
        folderPath: "/work",
        kind: "restore",
        selected: [],
    };
    const restore = (callId: string, command: AcpCommand = RESTORE): string => JSON.stringify({ callId, command, refusal: null, tool: "acp_restore" });
    const listOf = (signed: { payload: string }): string | undefined => (JSON.parse(signed.payload) as { list?: string }).list;
    const PLAN = JSON.stringify({ paths: [{ conflict: false, edited: false, op: "restore", path: "secret-name/plan.txt" }], phrase: "planned", token: "a".repeat(64) });

    it("is signed with the closed document it made, and the document is in no receipt", async () => {
        const commands = make([], {
            apply: () => {
                return { list: PLAN };
            },
        });
        const signed = await commands.execute(restore("r1"), "sig");

        expect(outcomeOf(signed)).toBe("accepted");
        expect(listOf(signed)).toBe(PLAN);
        // The relative paths in the document are held in memory until it is signed: the receipt log never has them.
        expect(open()).not.toContain("secret-name");
    });

    it("signs a redelivery of a plan after a lost answer without the list, and does not act again", async () => {
        let attempts = 0;
        const commands = make([], {
            apply: () => {
                attempts += 1;

                return { list: PLAN };
            },
        });

        await commands.execute(restore("r2"), "sig");

        const again = await commands.execute(restore("r2"), "sig");

        expect(listOf(again)).toBeUndefined();
        expect(attempts).toBe(1);
    });

    it("keeps an apply's phrase and counts in the receipt, and signs them again on a redelivery after a lost answer", async () => {
        const APPLIED = JSON.stringify({ counts: { restored: 3, skipped: 1 }, phrase: "restored" });
        let attempts = 0;
        const command = { ...RESTORE, dryRun: false, planToken: "a".repeat(64) };
        const commands = make([], {
            apply: () => {
                attempts += 1;

                return { keep: true, list: APPLIED };
            },
        });

        const first = await commands.execute(restore("r6", command), "sig");
        // A restart in between: the receipt log is all that is left.
        const again = await make([]).execute(restore("r6", command), "sig");

        expect(listOf(first)).toBe(APPLIED);
        expect(listOf(again)).toBe(APPLIED);
        expect(attempts).toBe(1);
        // The phrase and counts are in the receipt log, the way a commit's detail is.
        expect(open()).toContain("restored");
    });

    it("is refused with a fixed phrase, the same way on a redelivery", async () => {
        const commands = make([], {
            apply: () => {
                throw new Error("session_running");
            },
        });

        const first = await commands.execute(restore("r3"), "sig");
        const again = await commands.execute(restore("r3"), "sig");

        expect(outcomeOf(first)).toBe("session_running");
        expect(outcomeOf(again)).toBe("session_running");
    });

    it.each([true, false])("comes back refused as interrupted, not acknowledged, after the app went down inside it (dry run %s)", async (dryRun) => {
        const command = { ...RESTORE, dryRun };
        const first = make([], { apply: killedInside });

        first.execute(restore("r4", command), "sig");
        await vi.waitFor(() => expect(open()).toContain("r4"), { timeout: 20_000 });

        const applied: AcpCommand[] = [];
        const restarted = make(applied);

        await restarted.recover();

        const again = await restarted.execute(restore("r4", command), "sig");

        expect(outcomeOf(again)).toBe(RESTORE_INTERRUPTED);
        expect(applied).toEqual([]);
    });

    it("answers interrupted, and leaves interrupted on disk, when the folder sync fails after the new receipt was renamed into place", async () => {
        const APPLIED = JSON.stringify({ counts: { restored: 3, skipped: 1 }, phrase: "restored" });
        const command = { ...RESTORE, dryRun: false, planToken: "a".repeat(64) };
        const commands = make([], {
            apply: () => {
                injected.directorySync = true;

                return { keep: true, list: APPLIED };
            },
        });

        try {
            const first = await commands.execute(restore("r8", command), "sig");

            expect(outcomeOf(first)).toBe(RESTORE_INTERRUPTED);
        } finally {
            injected.directorySync = false;
        }

        // What a restart reads is what was answered: the file does not hold the success the answer refused to advertise.
        expect(open()).not.toContain("restored");

        const restarted = make([]);

        await restarted.recover();

        const afterRestart = await restarted.execute(restore("r8", command), "sig");

        expect(outcomeOf(afterRestart)).toBe(RESTORE_INTERRUPTED);
        expect(listOf(afterRestart)).toBeUndefined();
    });

    it("answers with the result the disk holds when the folder sync failed and the second write could not start, so a restart reads what was answered", async () => {
        const APPLIED = JSON.stringify({ counts: { restored: 3, skipped: 1 }, phrase: "restored" });
        const command = { ...RESTORE, dryRun: false, planToken: "a".repeat(64) };
        const commands = make([], {
            apply: () => {
                injected.directorySync = true;
                injected.thenRefuseTemporary = true;

                return { keep: true, list: APPLIED };
            },
        });

        try {
            const first = await commands.execute(restore("r9", command), "sig");
            const again = await commands.execute(restore("r9", command), "sig");

            expect(outcomeOf(first)).toBe("accepted");
            expect(listOf(first)).toBe(APPLIED);
            expect(listOf(again)).toBe(APPLIED);
        } finally {
            injected.directorySync = false;
            injected.refuseTemporary = false;
            injected.thenRefuseTemporary = false;
        }

        const restarted = make([]);

        await restarted.recover();

        const afterRestart = await restarted.execute(restore("r9", command), "sig");

        expect(listOf(afterRestart)).toBe(APPLIED);
    });

    it("is refused with a word the backend reads as a failure when the core will not sign the document", async () => {
        const failing = {
            ...fakeCore({}),
            acpSignList: () => {
                throw new Error("that restore result is not one the computer signs");
            },
        };
        const commands = new HostCommands({
            apply: () => {
                return { list: PLAN };
            },
            core: failing,
            log: () => undefined,
            receiptFile,
        });

        const signed = await commands.execute(restore("r5"), "sig");

        expect(outcomeOf(signed)).toBe("failed");

        // A redelivery after a lost answer signs the same refusal, not a bare `accepted` the backend could take for a plan that was never made.
        const again = await commands.execute(restore("r5"), "sig");

        expect(outcomeOf(again)).toBe("failed");
        expect(listOf(again)).toBeUndefined();
        expect(open()).toContain("failed");
    });

    it("does not advertise an apply's result when its receipt could not be written, and answers interrupted now, on a redelivery and after a restart", async () => {
        const APPLIED = JSON.stringify({ counts: { restored: 3, skipped: 1 }, phrase: "restored" });
        const command = { ...RESTORE, dryRun: false, planToken: "a".repeat(64) };
        const commands = make([], {
            apply: () => {
                // The log cannot be written any more once the files are back: its temporary file is refused.
                injected.refuseTemporary = true;

                return { keep: true, list: APPLIED };
            },
        });

        const first = await commands.execute(restore("r7", command), "sig");
        const again = await commands.execute(restore("r7", command), "sig");

        expect(outcomeOf(first)).toBe(RESTORE_INTERRUPTED);
        expect(listOf(first)).toBeUndefined();
        expect(outcomeOf(again)).toBe(RESTORE_INTERRUPTED);

        injected.refuseTemporary = false;

        const restarted = make([]);

        await restarted.recover();

        const afterRestart = await restarted.execute(restore("r7", command), "sig");

        expect(outcomeOf(afterRestart)).toBe(RESTORE_INTERRUPTED);
        expect(listOf(afterRestart)).toBeUndefined();
    });
});

describe("telling a coding-agent command from a device tool", () => {
    it("reads the tool name and nothing else, and treats anything unreadable as a device call", () => {
        expect(isAcpEnvelope("{\"tool\":\"acp_send\"}")).toBe(true);
        expect(isAcpEnvelope("{\"tool\":\"acp_cancel\"}")).toBe(true);
        expect(isAcpEnvelope("{\"tool\":\"fs_read\"}")).toBe(false);
        expect(isAcpEnvelope("{\"tool\":7}")).toBe(false);
        expect(isAcpEnvelope("not json")).toBe(false);
        expect(isAcpEnvelope("[]")).toBe(false);
    });
});

describe.each(["move", "handoff", "retire"] as const)("a %s", (kind) => {
    const MOVE = { agentKey: "claude", folderId: "f1", folderLabel: "neore", folderPath: "/work", kind, mode: "plan", repoKey: "0a".repeat(16), sessionId: "s1" } as unknown as AcpCommand;
    const move = (callId: string, command: AcpCommand = MOVE): string => JSON.stringify({ callId, command, refusal: null, tool: `acp_${kind}` });
    const listOf = (signed: { payload: string }): string | undefined => (JSON.parse(signed.payload) as { list?: string }).list;
    const PLAN = JSON.stringify({ phrase: "planned", rows: [{ change: "new", fate: "copied", path: "secret-name/plan.txt" }], token: "a".repeat(64) });
    const READY = JSON.stringify({ branch: "neore/0a1b2c3d", phrase: "ready", totals: {} });
    const APPLY: AcpCommand = { ...MOVE, mode: "apply", token: "a".repeat(64), worktree: { id: "0a1b2c3d" } } as AcpCommand;

    it("signs a plan with its document, which is in no receipt, and a redelivery without it", async () => {
        let attempts = 0;
        const commands = make([], {
            apply: () => {
                attempts += 1;

                return { list: PLAN };
            },
        });
        const first = await commands.execute(move("m1"), "sig");
        const again = await commands.execute(move("m1"), "sig");

        expect(listOf(first)).toBe(PLAN);
        expect(listOf(again)).toBeUndefined();
        expect(attempts).toBe(1);
        expect(open()).not.toContain("secret-name");
    });

    it("signs a finished apply's answer again after a lost answer and a restart, and never acts twice", async () => {
        let attempts = 0;
        const commands = make([], {
            apply: () => {
                attempts += 1;

                return { keep: true, list: READY };
            },
        });
        const first = await commands.execute(move("m2", APPLY), "sig");
        const again = await make([]).execute(move("m2", APPLY), "sig");

        expect(listOf(first)).toBe(READY);
        expect(listOf(again)).toBe(READY);
        expect(attempts).toBe(1);
    });

    it("is refused with its fixed word, the same way on a redelivery", async () => {
        const commands = make([], {
            apply: () => {
                throw new Error("changed_since");
            },
        });

        const first = await commands.execute(move("m3", APPLY), "sig");
        const again = await commands.execute(move("m3", APPLY), "sig");

        expect(outcomeOf(first)).toBe("changed_since");
        expect(outcomeOf(again)).toBe("changed_since");
    });

    it.each([APPLY, MOVE])("comes back refused as interrupted, and is not run again, after the app went down inside it (%#)", async (command) => {
        const first = make([], { apply: killedInside });

        first.execute(move("m4", command), "sig");
        await vi.waitFor(() => expect(open()).toContain("m4"), { timeout: 20_000 });

        const applied: AcpCommand[] = [];
        const restarted = make(applied);

        await restarted.recover();

        const again = await restarted.execute(move("m4", command), "sig");

        expect(outcomeOf(again)).toBe(RESTORE_INTERRUPTED);
        expect(applied).toEqual([]);
    });
});

describe("a sign-in call from another device", () => {
    const AUTH_START: AcpCommand = { agentKey: "helper", kind: "authStart", methodId: "device" };
    const WAITING = JSON.stringify({ attemptId: "a1", kind: "attempt", link: "https://login.example.com/device?state=s3cret", message: "Enter ABCD-1234", methodName: "Device", revision: 1, state: "waiting" });
    const envelope = JSON.stringify({ callId: "c1", command: AUTH_START, refusal: null, tool: "acp_auth_start" });
    const listOf = (signed: { payload: string }): string | undefined => (JSON.parse(signed.payload) as { list?: string }).list;

    it("is signed with its document from memory, keeps the link out of the receipt log, and answers a redelivery with a bare acceptance", async () => {
        const applied: AcpCommand[] = [];
        const commands = make(applied, {
            apply: (command) => {
                applied.push(command);

                return { list: WAITING };
            },
        });

        expect(listOf(await commands.execute(envelope, "sig"))).toBe(WAITING);
        expect(applied).toStrictEqual([AUTH_START]);

        // Nothing on disk holds the link or the words, whether the document was kept by a restart or not.
        const stored = readFileSync(receiptFile, "utf8");

        expect(stored).not.toContain("s3cret");
        expect(stored).not.toContain("ABCD-1234");

        // The same call delivered again (its answer was lost): acknowledged without running again, and with no document to sign.
        const again = await make(applied).execute(envelope, "sig");

        expect(listOf(again)).toBeUndefined();
        expect(outcomeOf(again)).toBe("accepted");
        expect(applied).toHaveLength(1);
    });
});

describe("what a Diagnostics page on another device asks", () => {
    const envelopeOf = (callId: string, command: AcpCommand): string => JSON.stringify({ callId, command, refusal: null, tool: "acp_usage_read" });
    const READ: AcpCommand = { kind: "usageRead", view: "now" };
    const listOf = (signed: { payload: string }): string | undefined => (JSON.parse(signed.payload) as { list?: string }).list;

    it("is answered each time with a new look, and takes no place in the receipt log", async () => {
        let looks = 0;
        const commands = make([], {
            apply: () => {
                looks += 1;

                return { list: `look ${String(looks)}` };
            },
        });

        const first = await commands.execute(envelopeOf("c1", READ), "sig");
        const second = await commands.execute(envelopeOf("c1", READ), "sig");

        expect([listOf(first), listOf(second)]).toStrictEqual(["look 1", "look 2"]);
        expect(existsSync(receiptFile)).toBe(false);
    });

    it("is refused with the reason alone when the computer cannot be read", async () => {
        const commands = make([], {
            apply: async () => {
                throw new Error("failed");
            },
        });
        const signed = await commands.execute(envelopeOf("c1", READ), "sig");

        expect(outcomeOf(signed)).toBe("failed");
        expect(listOf(signed)).toBeUndefined();
    });

    it("stops only once, however often the call is delivered", async () => {
        let stops = 0;
        const commands = make([], {
            apply: () => {
                stops += 1;

                return { list: "ended" };
            },
        });
        const stop = envelopeOf("c2", { force: true, kind: "usageStop", sessionId: "s-1" });

        await commands.execute(stop, "sig");
        await commands.execute(stop, "sig");

        expect(stops).toBe(1);
        expect(readFileSync(receiptFile, "utf8")).toContain("c2");
    });
});
