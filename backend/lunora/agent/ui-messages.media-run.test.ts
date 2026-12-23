/**
 * The record of what a media run was asked to do (`chat/lib/media-run-stamp.ts`) reaches the chat as the reply's `mediaRun`, for the
 * run's owner and its writers, and never reaches an organization reader, a public page or a snapshot.
 */
import { describe, expect, it } from "vitest";

import type { PublicThreadSourceMessage } from "../chat/lib/public-thread";
import { redactUIMessagesForPublicViewer, toPublicThreadMessages } from "../chat/lib/public-thread";
import { buildSnapshotMessages } from "../chat/lib/snapshot";
import { runStampFor, withRunRecord } from "../chat/lib/media-run-stamp";
import { orgReaderMessageRow, orgReaderUiMessage } from "./org-reader-projection";
import { toUIMessages } from "./ui-messages";

const run = { aspectRatio: "16:9", model: "fal-ai/nano-banana", referenceIds: ["msg:m0:0", "file:f1"], seed: 7 };
const settled = withRunRecord({ fal: { endpoint: "e" } }, runStampFor(undefined, { numImages: 2, requestedAt: 1, run, userId: "owner-id" }));

const reply = (providerMetadata: unknown) =>
    ({
        _creationTime: 1,
        _id: "m1",
        message: { content: [{ data: "storage:agent-files/x/1", mediaType: "image/png", type: "file" }], role: "assistant" },
        model: run.model,
        order: 1,
        providerMetadata,
        status: "success",
        stepOrder: 1,
        threadId: "t1",
        tool: false,
    }) as never;

describe("a media reply's run record", () => {
    it("is the UI message's mediaRun, validated, whatever the provider's own metadata says", () => {
        const [message] = toUIMessages([reply(settled)]);

        expect(message?.mediaRun).toEqual({ aspectRatio: "16:9", libraryReferences: 1, model: run.model, numImages: 2, referenceIds: ["msg:m0:0"], seed: 7 });
    });

    it("shows the run's own images by id to its owner and to a reader with a view grant alike, and no reader the id of a library file", () => {
        const [message] = toUIMessages([reply(settled)]);

        expect(message?.mediaRun?.referenceIds).toEqual(["msg:m0:0"]);
        expect(JSON.stringify([message, reply(settled)])).not.toContain("file:f1");
    });

    it("is absent for a reply written before it", () => {
        const [message] = toUIMessages([reply({ fal: { endpoint: "e" } })]);

        expect(message).not.toHaveProperty("mediaRun");
    });

    it("never reaches an organization reader: not on the message, not on its stored row", () => {
        const [message] = toUIMessages([reply(settled)]);
        const shown = orgReaderUiMessage(message as object);

        expect(shown).not.toHaveProperty("mediaRun");
        expect(JSON.stringify(shown)).not.toContain("msg:m0:0");
        expect(JSON.stringify(orgReaderMessageRow({ providerMetadata: settled }))).not.toContain("file:f1");
        expect(JSON.stringify(orgReaderMessageRow({ providerMetadata: settled }))).not.toContain("owner-id");
        expect(orgReaderMessageRow({ providerMetadata: settled }).providerMetadata).toMatchObject({ neoreMedia: { model: run.model } });
    });

    it("never reaches a public page or a snapshot, which rebuild their messages from an allow-list", () => {
        const [message] = toUIMessages([reply(settled)]);
        const source = [{ ...message, parts: [{ text: "hi", type: "text" }, ...message!.parts] }] as unknown as PublicThreadSourceMessage[];

        for (const shown of [
            toPublicThreadMessages(source, new Map([["m1", "safe"]])),
            redactUIMessagesForPublicViewer(source as never, new Map()),
            buildSnapshotMessages(source, false),
        ]) {
            expect(JSON.stringify(shown)).not.toContain("mediaRun");
            expect(JSON.stringify(shown)).not.toContain("file:f1");
            expect(JSON.stringify(shown)).not.toContain("owner-id");
        }
    });
});
