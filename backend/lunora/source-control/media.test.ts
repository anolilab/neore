/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/** The route a page loads a host's images and videos from: who may, what may, and where the token goes. */
import type { HttpActionCtx } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { githubDriver } from "./drivers/github";
import { answerMedia, serveMedia } from "./media";
import { IMAGE_MAX_BYTES } from "./media-kinds";
import { signMediaTicket } from "./media-ticket";

const { limit, TOKEN } = vi.hoisted(() => {
    return { limit: { ok: true }, TOKEN: "token-1" };
});

vi.mock("../lib/http-shard", () => {
    return { inSystemShard: async (context: unknown, _shard: string, handler: (ctx: unknown) => Promise<Response>) => await handler(context) };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), checkRateLimit: async () => limit };
});

vi.mock("./open-host", () => {
    return {
        openHost: async () => {
            const token = {
                accessToken: TOKEN,
                renew: async () => {
                    return { problem: "expired" };
                },
            };

            return { driver: githubDriver, readToken: async () => token };
        },
    };
});

const ID = "af1d5a16-8556-4bd3-8d5b-079f77f86d33";
const URL_OF_IT = `https://github.com/user-attachments/assets/${ID}`;
const SIGNED = `https://private-user-images.githubusercontent.com/1/2-${ID}.mp4?jwt=a.b-c`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 92 }, (_, index) => index)]);
const MP4 = new Uint8Array([0, 0, 0, 0x20, ...new TextEncoder().encode("ftypisom"), ...Array.from({ length: 88 }, (_, index) => index)]);
const NOW = Date.UTC(2026, 11, 24);
/** What a ticket for someone else's account would say. */
const OTHERS = Buffer.from('["user-b","octo/hello",7,9999999999999]').toString("hex");

/** What is fetched, and with which token. */
let fetched: { authorization: string | null; range: string | null; url: string }[];
let file: () => Response;
let html: string;

const file200 = (bytes: Uint8Array, headers: Record<string, string> = {}): Response =>
    new Response(new Uint8Array(bytes), { headers: { "content-length": String(bytes.byteLength), ...headers } });

beforeEach(() => {
    vi.stubEnv("STORAGE_SIGNING_SECRET", "test-secret");
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    fetched = [];
    limit.ok = true;
    file = () => file200(MP4);
    html = `<video src="${SIGNED}"></video>`;
    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init: RequestInit = {}) => {
            const url = String(input);
            const headers = new Headers(init.headers);

            fetched.push({ authorization: headers.get("authorization"), range: headers.get("range"), url });

            return url.startsWith("https://api.github.com/") ? Response.json({ body_html: html }) : file();
        }),
    );
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
});

const ticketOf = async (over: object = {}): Promise<string> =>
    (await signMediaTicket({ expiresAt: NOW + 1000, number: 7, repository: "octo/hello", userId: "user-a", ...over })) ?? "";
const load = async (ticket: string, { headers = {}, url = URL_OF_IT }: { headers?: Record<string, string>; url?: string } = {}): Promise<Response> =>
    await serveMedia(
        {} as HttpActionCtx,
        new Request(`https://backend.test/source-control/media/x?url=${encodeURIComponent(url)}`, { headers: { cookie: "session=1", ...headers } }),
        ticket,
    );

describe("a ticket", () => {
    it.each([
        ["forged", async () => `${(await ticketOf()).slice(0, -1)}x`],
        ["changed to another account", async () => ["m1", OTHERS, (await ticketOf()).split(".", 3)[2]].join(".")],
        ["over", async () => await ticketOf({ expiresAt: NOW })],
        ["nonsense", async () => "m1.zz.x"],
    ])("that is %s opens nothing, and the host is asked nothing", async (_name, ticket) => {
        const answer = await load(await ticket());

        expect(answer.status).toBe(404);
        expect(fetched).toEqual([]);
    });
});

describe("an upload", () => {
    it("is read with the token at the API alone; its storage gets neither the token nor a cookie", async () => {
        const answer = await load(await ticketOf());

        expect(answer.status).toBe(200);
        expect(Object.fromEntries(answer.headers)).toMatchObject({
            "cache-control": "private, max-age=3600",
            "content-security-policy": "default-src 'none'; sandbox",
            "content-type": "video/mp4",
            "x-content-type-options": "nosniff",
        });
        expect(new Uint8Array(await answer.arrayBuffer())).toEqual(MP4);
        expect(fetched).toEqual([
            { authorization: `Bearer ${TOKEN}`, range: null, url: "https://api.github.com/repos/octo/hello/pulls/7" },
            { authorization: null, range: null, url: SIGNED },
        ]);
    });

    it.each([
        ["not an upload of the host", "https://evil.test/x.png"],
        ["another page of the host", "https://github.com/octo/hello/raw/main/x.png"],
        ["no address", "x"],
    ])("that is %s is refused before any request", async (_name, url) => {
        expect((await load(await ticketOf(), { url })).status).toBe(404);
        expect(fetched).toEqual([]);
    });

    it("that is not in the text it is asked for with is not looked for elsewhere", async () => {
        html = "<p>nothing here</p>";

        expect((await load(await ticketOf())).status).toBe(404);
        expect(fetched).toHaveLength(1);
    });

    it("waits when the account loads too many", async () => {
        limit.ok = false;

        expect((await load(await ticketOf())).status).toBe(429);
        expect(fetched).toEqual([]);
    });

    it("is served in parts where the storage serves parts", async () => {
        file = () => new Response(MP4.slice(40, 50), { headers: { "content-length": "10", "content-range": "bytes 40-49/100" }, status: 206 });

        const answer = await load(await ticketOf(), { headers: { range: "bytes=40-49" } });

        expect(fetched.at(-1)?.range).toBe("bytes=40-49");
        expect(answer.status).toBe(206);
        expect(answer.headers.get("content-range")).toBe("bytes 40-49/100");
        expect(answer.headers.get("content-type")).toBe("video/mp4");
    });
});

describe(answerMedia, () => {
    it.each([
        ["bytes=0-1", 0, 1],
        ["bytes=30-", 30, 99],
        ["bytes=90-500", 90, 99],
    ])("cuts %s out itself where the host sends the whole file: a player that asks for a part plays nothing else", async (range, start, end) => {
        const answer = await answerMedia(file200(MP4), "demo.mp4", range);

        expect(answer.status).toBe(206);
        expect(answer.headers.get("content-range")).toBe(`bytes ${String(start)}-${String(end)}/100`);
        expect(new Uint8Array(await answer.arrayBuffer())).toEqual(MP4.slice(start, end + 1));
    });

    it("goes by the first bytes, whatever the file calls itself", async () => {
        const page = new TextEncoder().encode("<html><script>alert(1)</script></html>");
        const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

        expect((await answerMedia(file200(PNG, { "content-type": "text/html" }), "x.html", null)).headers.get("content-type")).toBe("image/png");
        expect((await answerMedia(file200(page, { "content-type": "image/png" }), "x.png", null)).status).toBe(415);
        expect((await answerMedia(file200(svg, { "content-type": "image/svg+xml" }), "x.svg", null)).status).toBe(415);
    });

    it("refuses a file that says it is too large, and stops one that does not say so", async () => {
        const big = { "content-length": String(IMAGE_MAX_BYTES + 1) };

        expect((await answerMedia(file200(PNG, big), "x.png", null)).status).toBe(413);

        let sent = 0;
        const endless = new ReadableStream<Uint8Array>({
            pull: (controller) => {
                controller.enqueue(sent === 0 ? PNG : new Uint8Array(1024 * 1024));
                sent += 1;
            },
        });
        const answer = await answerMedia(new Response(endless), "x.png", null);

        await expect(answer.arrayBuffer()).rejects.toThrow("larger than this shows");
        expect(sent).toBeLessThan(20);
    });
});
