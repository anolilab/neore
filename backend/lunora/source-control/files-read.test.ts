import { describe, expect, it, vi } from "vitest";

import { readCommitsPage, readFilesPage, requireComparison } from "./files-read";
import type { HostRequest } from "./origin-fetch";

const REF = { number: 7, repository: "octo/hello" };
const request = vi.fn() as unknown as HostRequest;
const at = (headSha: string, baseSha = "base1", baseBranch = "main") => {
    return { baseBranch, baseSha, headSha };
};
const CHANGED = "The pull request changed while its files were read";
const PAGE = { files: [], hasMore: false, page: 1 };

const driverReading = (...comparisons: ReturnType<typeof at>[]) => {
    const read = vi.fn();

    for (const comparison of comparisons) {
        read.mockResolvedValueOnce(comparison);
    }

    return { listFiles: vi.fn(async () => PAGE), readComparison: read };
};

describe("readFilesPage", () => {
    it("returns the page with the comparison it was read at when the pull request did not change around the read", async () => {
        const driver = driverReading(at("h1"), at("h1"));

        await expect(readFilesPage(driver, request, REF, 1)).resolves.toEqual({ ...PAGE, comparison: at("h1") });
        expect(driver.listFiles).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["a push", at("h1"), at("h2")],
        ["a retarget", at("h1", "base1", "main"), at("h1", "base1", "release")],
        ["the base moving", at("h1", "base1"), at("h1", "base2")],
    ])("refuses the page when %s happened while the files were read", async (_name, before, after) => {
        await expect(readFilesPage(driverReading(before, after), request, REF, 1)).rejects.toMatchObject({ message: CHANGED, status: 409 });
    });

    it("reads the comparison live before and after a later page, and holds both to the first page's comparison", async () => {
        const driver = driverReading(at("h1"), at("h1"));

        await expect(readFilesPage(driver, request, REF, 2, at("h1"))).resolves.toEqual({ ...PAGE, comparison: at("h1") });
        expect(driver.readComparison).toHaveBeenCalledTimes(2);
        expect(driver.listFiles).toHaveBeenCalledTimes(1);
    });

    it("refuses a later page when the pull request is no longer at the first page's comparison, and reads no page", async () => {
        const driver = driverReading(at("h2"));

        await expect(readFilesPage(driver, request, REF, 2, at("h1"))).rejects.toMatchObject({ message: CHANGED, status: 409 });
        expect(driver.listFiles).not.toHaveBeenCalled();
    });

    it("refuses a later page read while the pull request was elsewhere, even when it is back at the first comparison afterwards", async () => {
        // At B before the page is read, back at A for the one check after it: one check against the stored value would label B's page A's.
        await expect(readFilesPage(driverReading(at("h2"), at("h1")), request, REF, 2, at("h1"))).rejects.toMatchObject({ status: 409 });
        // At A before the page, at B after it.
        await expect(readFilesPage(driverReading(at("h1"), at("h2")), request, REF, 2, at("h1"))).rejects.toMatchObject({ status: 409 });
    });

    it("labels a commits page with the comparison both reads agree on, and refuses it when a force-push came between them", async () => {
        const commits = { commits: [], hasMore: false, page: 1 };
        const driver = (...reads: ReturnType<typeof at>[]) => {
            const readComparison = vi.fn();

            for (const read of reads) {
                readComparison.mockResolvedValueOnce(read);
            }

            return { listCommits: vi.fn(async () => commits), readComparison };
        };

        await expect(readCommitsPage(driver(at("h1"), at("h1")), request, REF, 1)).resolves.toEqual({ ...commits, comparison: at("h1") });
        await expect(readCommitsPage(driver(at("h1"), at("h2")), request, REF, 1)).rejects.toMatchObject({
            message: expect.stringContaining("commits"),
            status: 409,
        });
        await expect(readCommitsPage(driver(at("h2"), at("h1")), request, REF, 2, at("h1"))).rejects.toMatchObject({ status: 409 });
        await expect(readCommitsPage(driver(at("h1"), at("h2")), request, REF, 2, at("h1"))).rejects.toMatchObject({ status: 409 });
    });
});

describe("requireComparison", () => {
    const reading = (current: ReturnType<typeof at>) => {
        return { readComparison: vi.fn(async () => current) };
    };

    it("lets a write through while the pull request is still at the comparison the reviewer saw", async () => {
        await expect(requireComparison(reading(at("h1")), request, REF, at("h1"))).resolves.toBeUndefined();
    });

    it("refuses a write when neither side names a base commit, instead of taking two empty values for a match", async () => {
        await expect(requireComparison(reading(at("h1", "")), request, REF, at("h1", ""))).rejects.toMatchObject({ status: 409 });
    });

    it("refuses a write when the host names no base commit now, whatever the reviewer saw", async () => {
        await expect(requireComparison(reading(at("h1", "")), request, REF, at("h1"))).rejects.toMatchObject({ status: 409 });
    });

    it.each([
        ["a push", at("h2")],
        ["a retarget", at("h1", "base1", "release")],
        ["the base moving", at("h1", "base2")],
    ])("refuses a write queued for a comparison that %s has since left, instead of applying it", async (_name, current) => {
        await expect(requireComparison(reading(current), request, REF, at("h1"))).rejects.toMatchObject({ status: 409 });
    });
});
