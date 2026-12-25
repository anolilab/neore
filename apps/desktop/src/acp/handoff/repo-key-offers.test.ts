import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RepoKeyOffers } from "./repo-key-offers";

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

const rig = (set: (keys: Record<string, string>) => boolean = () => false, folders = 1) => {
    const ofFolders = vi.fn(async (_folders: ReadonlyArray<{ folderId: string; folderPath: string }>): Promise<Record<string, string> | undefined> => {
        return { f0: "0a".repeat(16) };
    });
    const onChange = vi.fn();
    const log = vi.fn();
    const consents = Array.from({ length: folders }, (_unused, index) => {
        return { folderId: `f${String(index)}`, folderPath: `/f${String(index)}` };
    });

    return { log, offers: new RepoKeyOffers({ consents: () => consents, keys: { ofFolders }, log, onChange, set }), ofFolders, onChange };
};

describe(RepoKeyOffers, () => {
    it("reads no more folders than a manifest offers, and asks for a new manifest only when the core has other hashes now", async () => {
        const set = vi.fn(() => false).mockReturnValueOnce(true);
        const { offers, ofFolders, onChange } = rig(set, 60);

        offers.refresh();
        // Nothing of it runs while the manifest is made.
        expect(ofFolders).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(ofFolders.mock.calls[0]?.[0]).toHaveLength(50);
        expect(onChange).toHaveBeenCalledTimes(1);

        // The manifest that asked for reads again: the same hashes end it.
        offers.refresh();
        offers.refresh();
        await vi.advanceTimersByTimeAsync(29_000);
        expect(ofFolders).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(ofFolders).toHaveBeenCalledTimes(2);
        expect(onChange).toHaveBeenCalledTimes(1);
    });

    it("leaves the core what it has while the backend does not answer, and asks again soon", async () => {
        const set = vi.fn(() => true);
        const { offers, ofFolders, onChange } = rig(set);

        ofFolders.mockResolvedValueOnce(undefined);
        offers.refresh();
        await vi.advanceTimersByTimeAsync(1);
        expect(set).not.toHaveBeenCalled();
        expect(onChange).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(set).toHaveBeenCalledTimes(1);
    });

    it("says what went wrong and reads again within the hour, with nothing asking", async () => {
        const { log, offers, ofFolders, onChange } = rig(() => {
            throw new Error("a repository key is not of the right shape");
        });

        offers.refresh();
        await vi.advanceTimersByTimeAsync(1);
        expect(log).toHaveBeenCalledTimes(1);
        expect(onChange).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(ofFolders).toHaveBeenCalledTimes(2);
    });
});
