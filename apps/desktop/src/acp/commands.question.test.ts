/**
 * A form answer relayed from the backend (`acp_answer`, `commands.ts`): it is carried out once, its receipt holds the call's id and, for a refusal, the
 * core's short reason, and the answer itself is written to no file here (the signed envelope that carried it stays with the backend).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AcpCommand } from "./commands";
import { HostCommands } from "./commands";

const SECRET_WORDS = "my-typed-answer-xyz";

let directory: string;
let receiptFile: string;

const command: AcpCommand = {
    answers: [
        { id: "f0", value: SECRET_WORDS },
        { id: "f1", value: [1] },
    ],
    kind: "questionAnswer",
    requestId: "q1",
    sessionId: "s1",
};

const core = (prepared: AcpCommand) => {
    return {
        acpPrepare: (envelope: string): string =>
            JSON.stringify({ ...(JSON.parse(envelope) as object), command: prepared, expiresAt: Date.now() + 60_000, refusal: null }),
        acpSign: (envelope: string, _signature: string, outcome: string): string =>
            JSON.stringify({ payload: JSON.stringify({ callId: (JSON.parse(envelope) as { callId: string }).callId, outcome }), signature: "signed" }),
        acpSignDetail: () => "",
        acpSignList: () => "",
        pairingEpoch: () => 0,
    };
};

const outcomeOf = (signed: { payload: string }): string => (JSON.parse(signed.payload) as { outcome: string }).outcome;

const make = (prepared: AcpCommand, apply: (command: AcpCommand) => string, file = receiptFile) =>
    new HostCommands({ apply, core: core(prepared), log: () => undefined, receiptFile: file });

const envelope = (callId: string): string => JSON.stringify({ callId, tool: "acp_answer" });

/** One delivery of a call, and the outcome that came back signed. */
const deliver = async (target: HostCommands, callId: string): Promise<string> => outcomeOf(await target.execute(envelope(callId), "sig"));

const everythingOnDisk = (): string =>
    readdirSync(directory)
        .map((name) => readFileSync(path.join(directory, name), "utf8"))
        .join("\n");

beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "neore-commands-question-"));
    receiptFile = path.join(directory, "receipts.json");
});

afterEach(() => {
    rmSync(directory, { force: true, recursive: true });
});

describe("an answer to a form question", () => {
    it("is applied once; a redelivery is acknowledged from its receipt, and no file holds the answer", async () => {
        const applied: AcpCommand[] = [];
        const commands = make(command, (given) => {
            applied.push(given);

            return "accepted";
        });

        expect(await deliver(commands, "c1")).toBe("accepted");
        expect(await deliver(commands, "c1")).toBe("accepted");
        expect(applied).toEqual([command]);
        expect(everythingOnDisk()).toContain("c1");
        expect(everythingOnDisk()).not.toContain(SECRET_WORDS);
    });

    it("records the core's short refusal, and a redelivery signs the same one without acting again", async () => {
        let acted = 0;
        const commands = make(command, () => {
            acted += 1;

            throw new Error("f1: wrong kind of value");
        });

        expect(await deliver(commands, "c2")).toBe("f1: wrong kind of value");
        expect(await deliver(commands, "c2")).toBe("f1: wrong kind of value");
        expect(acted).toBe(1);
        expect(everythingOnDisk()).not.toContain(SECRET_WORDS);

        const gone = make(
            { kind: "questionDecline", requestId: "q1", sessionId: "s1" },
            () => {
                throw new Error("already_answered");
            },
            path.join(directory, "other.json"),
        );

        expect(await deliver(gone, "c3")).toBe("already_answered");
    });

    it("is not held with its envelope as a send is: nothing is replayed after a restart", async () => {
        let hold = true;
        const commands = make(command, () => {
            hold = false;

            return "accepted";
        });

        await commands.execute(envelope("c4"), "sig");
        expect(hold).toBe(false);
        expect(JSON.parse(readFileSync(receiptFile, "utf8")) as { receipts: unknown[][] }).toEqual({ receipts: [["c4", expect.any(Number)]] });
    });
});
