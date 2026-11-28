import { describe, expect, it } from "vitest";

import { shouldIgnorePath } from "./shared";

describe("shouldIgnorePath", () => {
    it("leaves page URLs unprefixed, so a page window stays in its scope under any locale", () => {
        expect(shouldIgnorePath("/pages/1d0e2944-748e-4cd8-b8f4-7cd88273786a")).toBe(true);
        expect(shouldIgnorePath("/pages")).toBe(true);
    });

    it("does not match a path that only starts with the same letters", () => {
        expect(shouldIgnorePath("/pagesettings")).toBe(false);
        expect(shouldIgnorePath("/auth/sign-in")).toBe(false);
    });
});
