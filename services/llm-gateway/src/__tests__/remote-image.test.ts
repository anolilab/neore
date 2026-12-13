import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { inlineRemoteImages, MAX_REMOTE_IMAGE_BYTES, MAX_REMOTE_IMAGES, MAX_REMOTE_IMAGES_TOTAL_BYTES } from "../lib/remote-image.js";

const mockFetch = vi.fn();

beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

const image = (url: string) => {
    return { image_url: { detail: "low", url }, type: "image_url" };
};
const user = (...urls: string[]) => {
    return { content: [{ text: "look", type: "text" }, ...urls.map((url) => image(url))], role: "user" };
};
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const reply = (body: BodyInit | null, init: ResponseInit & { type?: string } = {}) =>
    new Response(body, { headers: { "content-type": init.type ?? "image/png" }, status: init.status ?? 200 });

describe("inlineRemoteImages", () => {
    it("replaces an address with the image it fetched, as a data: URL with the type the host sent", async () => {
        mockFetch.mockResolvedValue(reply(PNG_BYTES, { type: "image/png; charset=binary" }));

        const result = await inlineRemoteImages([user("https://cdn.example.com/a.png")]);

        expect(result).toEqual({
            messages: [
                {
                    content: [
                        { text: "look", type: "text" },
                        { image_url: { detail: "low", url: "data:image/png;base64,iVBORw==" }, type: "image_url" },
                    ],
                    role: "user",
                },
            ],
        });
        expect(mockFetch).toHaveBeenCalledWith(
            "https://cdn.example.com/a.png",
            expect.objectContaining({ headers: { accept: "image/*" }, redirect: "manual", signal: expect.any(AbortSignal) }),
        );
    });

    it("takes the bare-string address and names a jpg as jpeg", async () => {
        mockFetch.mockResolvedValue(reply(PNG_BYTES, { type: "image/jpg" }));

        const result = await inlineRemoteImages([{ content: [{ image_url: "https://cdn.example.com/a.jpg", type: "image_url" }], role: "user" }]);

        expect(result).toEqual({ messages: [{ content: [{ image_url: { url: "data:image/jpeg;base64,iVBORw==" }, type: "image_url" }], role: "user" }] });
    });

    it("leaves inline images, text, other roles and messages without images as they were, and fetches nothing", async () => {
        const messages = [
            { content: "hi", role: "system" },
            { content: [image("data:image/png;base64,iVBORw0KGgo=")], role: "user" },
            { content: [image("https://10.0.0.5/a.png")], role: "tool" },
        ];

        expect(await inlineRemoteImages(messages)).toEqual({ messages });
        expect(mockFetch).not.toHaveBeenCalled();
    });

    it("refuses a redirect, whose host was never checked, and does not follow it", async () => {
        mockFetch.mockResolvedValue(new Response(null, { headers: { location: "https://10.0.0.5/a.png" }, status: 302 }));

        expect(await inlineRemoteImages([user("https://cdn.example.com/a.png")])).toEqual({ error: "image_url must not redirect" });
        expect(mockFetch).toHaveBeenCalledOnce();
    });

    it.each([
        [() => reply("nope", { status: 404 }), "image_url could not be fetched (HTTP 404)"],
        [() => reply("<svg/>", { type: "image/svg+xml" }), "image_url must be a gif, jpeg, png or webp image"],
        [() => reply("<html>", { type: "text/html" }), "image_url must be a gif, jpeg, png or webp image"],
    ])("refuses an answer that is not an image (%#)", async (makeReply, error) => {
        mockFetch.mockResolvedValue(makeReply());

        expect(await inlineRemoteImages([user("https://cdn.example.com/a.png")])).toEqual({ error });
    });

    it("refuses an image with no bytes, which no model can read", async () => {
        mockFetch.mockResolvedValue(reply(new Uint8Array()));

        expect(await inlineRemoteImages([user("https://cdn.example.com/empty.png")])).toEqual({ error: "image_url is empty" });
    });

    it("spends only the byte budget it is given", async () => {
        // A fresh body for each call: a body can be read once.
        mockFetch.mockImplementation(async () => reply(new Uint8Array(1000)));

        expect(await inlineRemoteImages([user("https://cdn.example.com/a.png")], 999)).toEqual({ error: "image_url is too large" });
        expect(await inlineRemoteImages([user("https://cdn.example.com/a.png")], 1000)).toHaveProperty("messages");
    });

    it("refuses a host that cannot be reached", async () => {
        mockFetch.mockRejectedValue(new TypeError("fetch failed"));

        expect(await inlineRemoteImages([user("https://cdn.example.com/a.png")])).toEqual({ error: "image_url could not be fetched" });
    });

    it("stops reading a body that grows past the limit, whatever its headers say", async () => {
        const cancel = vi.fn();
        // No content-length: only the bytes counted as they arrive can stop it.
        const body = new ReadableStream<Uint8Array>({
            cancel,
            pull(controller) {
                controller.enqueue(new Uint8Array(1_000_000));
            },
        });

        mockFetch.mockResolvedValue(reply(body));

        expect(await inlineRemoteImages([user("https://cdn.example.com/huge.png")])).toEqual({ error: "image_url is too large" });
        expect(cancel).toHaveBeenCalled();
    });

    it("counts every remote image of a request against one budget", async () => {
        const size = MAX_REMOTE_IMAGE_BYTES;

        expect(size * 2).toBe(MAX_REMOTE_IMAGES_TOTAL_BYTES);

        mockFetch.mockImplementation(async () => reply(new Uint8Array(size)));

        // Two images of the per-image limit use the whole budget; a third has nothing left.
        expect(await inlineRemoteImages([user("https://a.example.com/1.png", "https://a.example.com/2.png", "https://a.example.com/3.png")])).toEqual({
            error: "image_url is too large",
        });
    });

    it("limits how many remote images one request may carry", async () => {
        mockFetch.mockImplementation(async () => reply(PNG_BYTES));

        const urls = Array.from({ length: MAX_REMOTE_IMAGES + 1 }, (_, index) => `https://cdn.example.com/${index}.png`);

        expect(await inlineRemoteImages([user(...urls)])).toEqual({ error: `A request may carry at most ${MAX_REMOTE_IMAGES} remote images` });
    });
});
