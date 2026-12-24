/**
 * The note about a connector to sign in to again is the owner's own: it reaches the thread's UI message as `connectorStates`
 * (not on the parts' metadata), and an organization reader of a shared chat gets neither the field nor the stored note.
 */
import { describe, expect, it } from "vitest";

import { withConnectorStates } from "./connector-state-shape";
import { orgReaderMessageRow, orgReaderUiMessage } from "./org-reader-projection";
import { toUIMessages } from "./ui-messages";

const notion = { kind: "signed_out" as const, name: "Notion", slug: "notion" };

const reply = (providerMetadata: unknown) =>
    ({
        _creationTime: 1,
        _id: "m1",
        message: { content: [{ text: "I cannot reach Notion.", type: "text" }], role: "assistant" },
        order: 1,
        providerMetadata,
        status: "success",
        stepOrder: 1,
        threadId: "t1",
        tool: false,
        userId: "alice",
    }) as never;

describe("toUIMessages: a connector to sign in to again", () => {
    it("carries the note as `connectorStates`, and keeps it off the parts' metadata", () => {
        const [message] = toUIMessages([reply(withConnectorStates({}, [notion]))]);

        expect(message?.connectorStates).toStrictEqual([notion]);
        expect(JSON.stringify(message?.parts)).not.toContain("connectorState");
    });

    it("carries nothing for a reply without the note", () => {
        const [message] = toUIMessages([reply({ neore: { billed: true } })]);

        expect(message).not.toHaveProperty("connectorStates");
    });
});

describe("an organization reader of a shared chat", () => {
    it("is sent neither the stored note nor the UI field", () => {
        const row = orgReaderMessageRow({ providerMetadata: withConnectorStates({ neore: { billed: true } }, [notion]) });

        expect(JSON.stringify(row)).not.toContain("connectorState");
        expect(row.providerMetadata).toStrictEqual({ neore: { billed: true } });
        expect(orgReaderUiMessage({ connectorStates: [notion], id: "m1" })).toStrictEqual({ id: "m1" });
    });
});
