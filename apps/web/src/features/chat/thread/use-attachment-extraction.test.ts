/** `extractionPollDelay`: how often a file's reading is looked at again, and when it stops. */
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings[0] };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {};
        },
    };
});

const { extractionPollDelay } = await import("./use-attachment-extraction");

describe("extractionPollDelay", () => {
    it("looks at a document job every two seconds: it reads for minutes", () => {
        expect(extractionPollDelay({ cancellable: true, progress: { pagesDone: 3, pagesTotal: 12 }, status: "processing" })).toBe(2000);
    });

    it("looks at a parser's read every second: it reads for seconds", () => {
        expect(extractionPollDelay({ status: "processing" })).toBe(1000);
        expect(extractionPollDelay({ status: "pending" })).toBe(1000);
    });

    it("looks again before the first answer is in", () => {
        expect(extractionPollDelay(undefined)).toBe(1000);
    });

    it("stops once the reading has settled, a stopped one included", () => {
        expect(extractionPollDelay({ status: "completed" })).toBe(false);
        expect(extractionPollDelay({ reason: "cancelled", status: "failed" })).toBe(false);
        expect(extractionPollDelay({ status: "unsupported" })).toBe(false);
    });

    it("stops for a file that is not the person's: nothing will change", () => {
        expect(extractionPollDelay(null)).toBe(false);
    });
});
