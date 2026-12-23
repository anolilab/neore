/**
 * An organization reader is sent a chat's content, not the account of whoever started a media run: the run's `neoreMedia.runBy` never
 * reaches them on a stored row, a UI message part, a call's metadata or a stream delta, whatever the row's state. The rest of the run's
 * stamp (the image count, the Stopped mark, the job stamp) stays, since the thread view reads it.
 */
import { describe, expect, it } from "vitest";

import { runStampFor, withStoppedMark } from "../chat/lib/media-run-stamp";
import { orgReaderDelta, orgReaderMessageRow, orgReaderUiMessage } from "./org-reader-projection";

const pending = runStampFor({ neoreJob: { jobId: "j1" } }, { numImages: 3, requestedAt: 1, userId: "owner-account-id" });
// A run that failed keeps the stamp it was written with unless the job settles it: the projection must not depend on that.
const failed = { ...pending, neoreMedia: { ...pending.neoreMedia, error: "x" } };
// A stopped row is settled (no author), but a row an older build stopped may still carry one.
const stoppedWithAuthor = { ...withStoppedMark(pending), neoreMedia: { numImages: 3, runBy: "owner-account-id", stopped: true } };

describe.each([
    ["pending", pending],
    ["failed", failed],
    ["stopped", stoppedWithAuthor],
])("a %s media row sent to an organization reader", (_state, stamp) => {
    it("has no author on the stored row", () => {
        const shown = orgReaderMessageRow({ providerMetadata: stamp, userId: "owner-account-id" });

        expect(JSON.stringify(shown)).not.toContain("owner-account-id");
        expect(shown.providerMetadata).toMatchObject({ neoreJob: { jobId: "j1" }, neoreMedia: { numImages: 3 } });
    });

    it("has no author on the message's parts, a call's metadata or a delta", () => {
        const part = { providerMetadata: stamp, text: "__IMAGE_GENERATING__", type: "text" };
        const shown = orgReaderUiMessage({ parts: [{ ...part, callProviderMetadata: stamp }], userId: "owner-account-id" });

        expect(JSON.stringify(shown)).not.toContain("owner-account-id");
        expect(JSON.stringify(orgReaderDelta({ parts: [part] }))).not.toContain("owner-account-id");
    });
});

describe("a stopped row", () => {
    it("keeps its Stopped mark for the reader", () => {
        const shown = orgReaderMessageRow({ providerMetadata: stoppedWithAuthor });

        expect(shown.providerMetadata).toMatchObject({ neoreMedia: { stopped: true } });
    });
});
