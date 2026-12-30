/** A reply is masked as it streams: a configured value split across two pieces is still caught, and the work does not grow with the pieces' number. */
import { describe, expect, it, vi } from "vitest";

import { AgentSession } from "./session";
import { memoryAgent, readTranscript, transcriptPlayer } from "./testing/harness";

const SECRET = "TOKEN-123456";
const mask = (text: string): string => text.replaceAll(SECRET, "***");

const setup = async () => {
    const agent = memoryAgent();
    const work = { scanned: 0 };
    const text = vi.fn();
    const turnEnded = vi.fn();
    const session = new AgentSession({
        agentKey: "example",
        agentLabel: "Example",
        appVersion: "9.9.9",
        folder: "/work",
        gate: {
            ask: async () => {
                return { outcome: "cancelled" };
            },
            cancelRequest: () => false,
            cancelSession: () => {},
        },
        observer: {
            permissionRequested: () => {},
            permissionResolved: () => {},
            sessionEnded: () => {},
            sessionOpened: () => {},
            text,
            thought: () => {},
            tool: () => {},
            turnEnded,
            turnStarted: () => {},
        },
        onChange: () => {},
        process: {
            ...agent.process,
            scrub: (value: string) => {
                work.scanned += value.length;

                return mask(value);
            },
            secretLength: SECRET.length,
        },
    });

    await Promise.all([session.start(), transcriptPlayer(agent).play(readTranscript("handshake-and-prompt").slice(0, 4))]);

    let turns = 0;

    /** One turn whose reply arrives in these pieces; resolves with what the observer was handed for it, in order. */
    const reply = async (pieces: string[]): Promise<string[]> => {
        turns += 1;

        const turnId = `turn-${String(turns)}`;
        const prompts = () => agent.written.filter((frame) => frame.method === "session/prompt");

        session.send("go", { origin: undefined, turnId });
        await expect.poll(() => prompts().length).toBe(turns);

        for (const piece of pieces) {
            agent.say({ method: "session/update", params: { sessionId: "sess_1", update: { content: { text: piece, type: "text" }, sessionUpdate: "agent_message_chunk" } } });
        }

        agent.say({ id: prompts().at(-1)?.id as number, result: { stopReason: "end_turn" } });
        await expect.poll(() => turnEnded.mock.calls.some((call) => call[1] === turnId)).toBe(true);

        return text.mock.calls.filter((call) => call[1] === turnId).map((call) => call[2] as string);
    };

    return { reply, work };
};

/** What handing out masked text piece by piece gave before the window: the whole text scrubbed at each piece, the last `secret - 1` characters held back. */
const reference = (pieces: string[]): string[] => {
    const out: string[] = [];
    let full = "";
    let sent = 0;

    for (const piece of pieces) {
        full += piece;

        const masked = mask(full);
        const end = Math.max(0, masked.length - (SECRET.length - 1));

        if (end > sent) {
            out.push(masked.slice(sent, end));
            sent = end;
        }
    }

    const masked = mask(full);

    if (masked.length > sent) {
        out.push(masked.slice(sent));
    }

    return out;
};

describe("masking a reply as it streams", () => {
    // Long enough for the window to move up several times, with the value at the start, in the middle (across a move) and at the end.
    const text = `${SECRET} ${"lorem ".repeat(12)}${SECRET}${"ipsum ".repeat(14)}${SECRET}${SECRET} ${"dolor ".repeat(9)}${SECRET}`;

    it("never lets a value split at any position through, and hands out exactly what the whole-text scrub did", async () => {
        const { reply } = await setup();

        for (let cut = 1; cut < text.length; cut += 1) {
            const pieces = [text.slice(0, cut), text.slice(cut)];
            // eslint-disable-next-line no-await-in-loop -- one turn at a time
            const handed = await reply(pieces);

            expect(handed.join("")).toBe(mask(text));
            expect(handed.join("")).not.toContain(SECRET.slice(0, 6));
            expect(handed).toEqual(reference(pieces));
        }
    });

    it("does the same for a reply in many small pieces cut at every position of the value", async () => {
        const { reply } = await setup();

        for (const size of [1, 2, 5, 11, 12, 13, 29]) {
            const pieces = text.match(new RegExp(`[^]{1,${String(size)}}`, "gu")) ?? [];
            // eslint-disable-next-line no-await-in-loop -- one turn at a time
            const handed = await reply(pieces);

            expect(handed).toEqual(reference(pieces));
        }
    });

    it("scrubs a number of characters in proportion to the reply, however many pieces it comes in", async () => {
        const { reply, work } = await setup();
        const pieces = Array.from({ length: 4000 }, (_, index) => (index % 400 === 0 ? SECRET : "abcdefghij"));
        const total = pieces.join("").length;
        const before = work.scanned;
        const handed = await reply(pieces);

        expect(handed.join("")).toBe(mask(pieces.join("")));
        // Scrubbing the whole text for each piece would be about 2000 times the reply.
        expect(work.scanned - before).toBeLessThan(total * 25);
    });
});
