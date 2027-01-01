/**
 * The handoff a divider stores (and the work-state section inside it) reaches only the model that takes over and the owner's own
 * reads: not the public share page, a snapshot link, a reader's own copy of either, or a reader who is not the owner. A sentinel in
 * the stored handoff is looked for in what each reader is sent.
 */
import { describe, expect, it } from "vitest";

import { buildSnapshotMessages } from "../chat/lib/snapshot";
import { copyTurnsOf, copyTurnsOfSnapshot, withFilesAsPlaceholders } from "../chat/lib/shared-chat-copy";
import { toPublicThreadMessages } from "../chat/lib/public-thread";
import { agentSwitchOf, agentSwitchRowContent, withoutSwitchIds } from "./agent-switch-logic";
import { toUIMessages } from "./ui-messages";

const SENTINEL = "WORK-STATE-SENTINEL-1f3a9c";
const HANDOFF = `You are taking over.\n\nWORK STATE, as the previous agent held it at 2026-12-18 10:42 UTC:\n> open: ${SENTINEL}`;

const textRow = (order: number, role: "assistant" | "user", text: string) => {
    return {
        _creationTime: order + 1,
        _id: `row-${String(order)}-${role}`,
        message: role === "user" ? { content: text, role } : { content: [{ text, type: "text" }], role },
        order,
        status: "success",
        stepOrder: role === "user" ? 0 : 1,
        text,
        threadId: "thread",
        tool: false,
        userId: "owner",
    };
};

const divider = () => {
    const content = agentSwitchRowContent({
        from: { kind: "model", model: "openai/gpt-4.1-mini" },
        handoff: HANDOFF,
        mode: "portable",
        startMessageId: "row-0-user",
        summarized: false,
        to: { kind: "model", model: "google/gemini-2.5-flash-lite" },
    } as never);

    return { _creationTime: 3, _id: "divider", ...content, order: 1, status: "success", stepOrder: 0, threadId: "thread", tool: false, userId: "owner" };
};

const rows = (): (Record<string, unknown> & { providerMetadata?: unknown })[] => [
    textRow(0, "user", "hello"),
    textRow(0, "assistant", "hi"),
    divider(),
    textRow(2, "user", "go on"),
    textRow(2, "assistant", "ok"),
];

describe("the stored handoff", () => {
    it("is on the divider row, so the sentinel is looked for in the right place", () => {
        expect(agentSwitchOf(divider())?.handoff).toContain(SENTINEL);
    });

    it("is not in the UI messages a non-owner is sent, nor in any of the public projections built from them", () => {
        const ui = toUIMessages(rows().map((row) => withoutSwitchIds(row)) as never);
        const wire = toUIMessages(rows() as never);
        const snapshot = buildSnapshotMessages(wire as never, true);

        expect(JSON.stringify(ui)).not.toContain(SENTINEL);
        // The owner's own wire form names the divider but never carries the handoff text.
        expect(JSON.stringify(wire)).not.toContain(SENTINEL);
        expect(JSON.stringify(toPublicThreadMessages(wire as never))).not.toContain(SENTINEL);
        expect(JSON.stringify(snapshot)).not.toContain(SENTINEL);
        expect(JSON.stringify(snapshot)).not.toContain("WORK STATE");
        expect(JSON.stringify(copyTurnsOf(toPublicThreadMessages(withFilesAsPlaceholders(wire as never))))).not.toContain(SENTINEL);
        expect(JSON.stringify(copyTurnsOfSnapshot(snapshot))).not.toContain(SENTINEL);
    });

    it("is outside the allow-list of text turns: the divider is no turn of any of them", () => {
        const wire = toUIMessages(rows() as never);
        const turns = copyTurnsOf(toPublicThreadMessages(wire as never));

        expect(turns.map((turn) => turn.text)).toStrictEqual(["hello", "hi", "go on", "ok"]);
        expect(buildSnapshotMessages(wire as never, true).flatMap((message) => message.parts.map((part) => part.type))).not.toContain("data-agentSwitch");
    });

    it("is dropped from a stored row a reader who is not the owner is sent", () => {
        expect(JSON.stringify(withoutSwitchIds(divider()))).not.toContain(SENTINEL);
        // The owner's row keeps it: it is the owner's own thread.
        expect(JSON.stringify(divider())).toContain(SENTINEL);
    });
});
