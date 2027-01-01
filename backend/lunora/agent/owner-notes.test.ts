import { describe, expect, it } from "vitest";

import { toPublicThreadMessages } from "../chat/lib/public-thread";
import { buildSnapshotMessages } from "../chat/lib/snapshot";
import { CONNECTOR_STATE_KEY, rowsForViewer } from "./connector-state-shape";
import { orgReaderMessageRow, orgReaderUiMessage } from "./org-reader-projection";
import { OWNER_NOTES, withoutNeoreKeys } from "./owner-notes";
import { toUIMessages } from "./ui-messages";

/** A value nothing reads as a note, so that a reader which drops only what it can read shows up. */
const SECRET = "SECRET-NOTE";

const parts = (message: string) => [{ text: message, type: "text" as const }];

describe("the notes of a reply that are its owner's", () => {
    it("names the connector note by the key it is stored under", () => {
        expect(OWNER_NOTES.map(({ key }) => key)).toContain(CONNECTOR_STATE_KEY);
    });

    it.each(OWNER_NOTES)("sends $key to the owner and to no other reader", ({ field, key }) => {
        const row = { providerMetadata: { neore: { billed: false, [key]: SECRET } }, userId: "owner" };
        const without = { providerMetadata: { neore: { billed: false } }, userId: "owner" };

        expect(rowsForViewer([row], "owner")).toEqual([row]);
        expect(rowsForViewer([row], "reader")).toEqual([without]);
        expect(rowsForViewer([row], null)).toEqual([without]);
        expect(orgReaderMessageRow(row)).toEqual({ providerMetadata: { neore: { billed: false } } });
        expect(orgReaderUiMessage({ [field]: SECRET, id: "m1" })).toEqual({ id: "m1" });

        const stored = {
            _creationTime: 1,
            _id: "m1",
            message: { content: parts("Done."), role: "assistant" },
            order: 0,
            providerMetadata: row.providerMetadata,
            status: "success",
            stepOrder: 0,
            text: "Done.",
            threadId: "t1",
            tool: false,
        };

        expect(JSON.stringify(toUIMessages([stored as never]).flatMap((message) => message.parts))).not.toContain(SECRET);

        const message = { _creationTime: 1, [field]: SECRET, fileIds: undefined, id: "m1", parts: parts("Done."), role: "assistant", status: "success" };

        for (const shown of [toPublicThreadMessages([message as never]), buildSnapshotMessages([message as never], true)]) {
            expect(JSON.stringify(shown)).toContain("Done.");
            expect(JSON.stringify(shown)).not.toContain(SECRET);
        }
    });

    it("drops a key whatever it holds, and hands back what has none of them", () => {
        const kept = { neore: { billed: false } };

        expect(withoutNeoreKeys({ neore: { billed: false, hostSteps: "not a shape" } }, ["hostSteps"])).toEqual(kept);
        expect(withoutNeoreKeys(kept, ["hostSteps"])).toBe(kept);
        expect(withoutNeoreKeys(undefined, ["hostSteps"])).toBeUndefined();
    });
});
