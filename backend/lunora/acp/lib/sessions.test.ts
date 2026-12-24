import { describe, expect, it } from "vitest";
import { canReopenSession } from "./sessions";

const session = { agentKey: "claude", awaitingForkResult: true, deviceId: "d1", folderId: "f1", status: "ended", userId: "u1" } as never;
const device = {
    _id: "d1",
    acpOffers: [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" }],
    encryptedSecret: "secret",
    userId: "u1",
} as never;

describe("canReopenSession", () => {
    it("is true for an ended fork awaiting its result on a paired computer that still offers the pair", () => {
        expect(canReopenSession(session, device)).toBe(true);
    });

    it.each([
        ["no computer", null],
        ["a computer that is no longer paired", { ...(device as object), encryptedSecret: undefined }],
        ["another computer", { ...(device as object), _id: "d2" }],
        ["another owner's computer", { ...(device as object), userId: "u2" }],
        ["a computer that no longer offers the pair", { ...(device as object), acpOffers: [] }],
    ])("is false with %s", (_what, other) => {
        expect(canReopenSession(session, other as never)).toBe(false);
    });

    it("is false for an ended session that is not a fork, and for one that has not ended", () => {
        expect(canReopenSession({ ...(session as object), awaitingForkResult: undefined } as never, device)).toBe(false);
        expect(canReopenSession({ ...(session as object), status: "starting" } as never, device)).toBe(false);
        expect(canReopenSession(null, device)).toBe(false);
    });
});
