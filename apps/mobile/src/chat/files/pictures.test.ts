import { afterEach, describe, expect, it, vi } from "vitest";

import { createPictures } from "./pictures";

const phone = () => {
    const files = new Set<string>();
    let made = 0;

    return {
        files,
        tools: {
            clear: async () => files.clear(),
            download: vi.fn<(url: string, mediaType: string) => Promise<string | undefined>>(async () => {
                made += 1;

                const uri = `file:///shown/${String(made)}`;

                files.add(uri);

                return uri;
            }),
            remove: (uri: string) => {
                files.delete(uri);
            },
        },
    };
};

const picture = (url: string, threadId = "t1") => {
    return { mediaType: "image/png", threadId, url };
};

afterEach(() => {
    vi.useRealTimers();
});

describe(createPictures, () => {
    it("fetches a picture once, whatever its signature says by then", async () => {
        const { files, tools } = phone();
        const pictures = createPictures(tools);

        await expect(pictures.get(picture("https://s.test/a?sig=1"))).resolves.toBe("file:///shown/1");
        await expect(pictures.get(picture("https://s.test/a?sig=2"))).resolves.toBe("file:///shown/1");
        expect(tools.download).toHaveBeenCalledOnce();
        expect([...files]).toStrictEqual(["file:///shown/1"]);
    });

    it("leaves nothing after a sign-out, nor of a picture still on its way", async () => {
        const { files, tools } = phone();
        const pictures = createPictures(tools);

        await pictures.get(picture("https://s.test/a"));

        const late = pictures.get(picture("https://s.test/b"));

        await pictures.clear();

        await expect(late).resolves.toBeUndefined();
        expect([...files]).toStrictEqual([]);
    });

    it("removes a refused chat's pictures, one still on its way too, and no other chat's", async () => {
        const { files, tools } = phone();
        const pictures = createPictures(tools);

        await pictures.get(picture("https://s.test/a", "t1"));
        await pictures.get(picture("https://s.test/b", "t2"));

        const late = pictures.get(picture("https://s.test/c", "t1"));

        pictures.forget(["t1"]);

        await expect(late).resolves.toBeUndefined();
        await vi.waitFor(() => expect([...files]).toStrictEqual(["file:///shown/2"]));
    });

    it("removes the pictures of chats a complete list no longer holds, but not one fetched since that list was read", async () => {
        const { files, tools } = phone();
        const pictures = createPictures(tools);

        vi.useFakeTimers({ now: 100, toFake: ["Date"] });
        await pictures.get(picture("https://s.test/a", "gone"));
        await pictures.get(picture("https://s.test/b", "live"));
        vi.setSystemTime(300);
        await pictures.get(picture("https://s.test/c", "new"));
        vi.useRealTimers();
        pictures.keepOnly(["live"], { readStartedAt: 200 });

        await vi.waitFor(() => expect([...files]).toStrictEqual(["file:///shown/2", "file:///shown/3"]));
    });

    it("asks again for one that failed", async () => {
        const { tools } = phone();
        const pictures = createPictures(tools);

        tools.download.mockRejectedValueOnce(new Error("offline"));

        await expect(pictures.get(picture("https://s.test/a"))).resolves.toBeUndefined();
        await expect(pictures.get(picture("https://s.test/a"))).resolves.toBe("file:///shown/1");
    });

    it("keeps no more than its limit, those shown last", async () => {
        const { files, tools } = phone();
        const pictures = createPictures(tools, 2);

        await pictures.get(picture("https://s.test/a"));
        await pictures.get(picture("https://s.test/b"));
        await pictures.get(picture("https://s.test/a"));
        await pictures.get(picture("https://s.test/c"));
        await vi.waitFor(() => expect([...files]).toStrictEqual(["file:///shown/1", "file:///shown/3"]));
    });
});
