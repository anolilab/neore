import { describe, expect, it } from "vitest";

import type { AcpView } from "../acp/types";
import { tooLargeFolders } from "./checkpoints-too-large";

const view = (on: Record<string, boolean>): AcpView =>
    ({ agents: [], consents: [], envNames: [], folderFeatures: Object.fromEntries(Object.entries(on).map(([id, checkpoints]) => [id, { checkpoints }])) }) as unknown as AcpView;

describe("the folders whose latest copy was too large", () => {
    it("lists a folder with its switch on, with the one name it holds, and leaves a switched-off folder out", () => {
        const found = tooLargeFolders(
            [
                { directory: ".cache", folderId: "f1" },
                { folderId: "f2" },
                { directory: "dist", folderId: "f3" },
            ],
            view({ f1: true, f2: true, f3: false }),
        );

        expect(found).toEqual({ f1: { directory: ".cache" }, f2: {} });
    });
});
