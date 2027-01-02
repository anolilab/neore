import { encodeFrame, messagePieces, readNumber, RESET, resetPayload } from "@neore/preview-wire/frames";
import { MAX_REQUEST_BYTES, MAX_REQUESTS, MAX_RESPONSE_BYTES, MAX_VIEWER_SOCKETS } from "@neore/preview-wire/limits";
import { createShareId, mintTicket } from "@neore/preview-wire/tickets";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEVICE, DOMAIN, KEY, OWNER, SITE, TestRelay } from "./test-relay";

const VIEWER_COOKIE = /^__Host-neore_pv=[\w-]{32}\.[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=None; Partitioned$/u;

const encoder = new TextEncoder();

describe("the relay", () => {
    let relay: TestRelay;

    beforeAll(async () => {
        relay = await TestRelay.start();
    });
    afterAll(async () => {
        await relay.stop();
    });

    const get = async (url: string, cookie: string, headers: Record<string, string> = {}) =>
        await relay.fetch(url, { headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin", ...headers } });

    describe("who gets in", () => {
        it("answers every address that is no share the same", async () => {
            const bodies = [];

            for (const url of [
                `https://${DOMAIN}/`,
                `https://www.${DOMAIN}/`,
                `https://a.b.${DOMAIN}/`,
                "https://elsewhere.example/",
                `https://${"a".repeat(25)}1.${DOMAIN}/`,
            ]) {
                const answer = await relay.fetch(url);

                expect(answer.status).toBe(404);
                bodies.push(await answer.text());
            }

            expect(new Set(bodies).size).toBe(1);
        });

        it("answers everyone without a grant the same, whatever the reason", async () => {
            const { host, id } = await relay.share();
            const cookie = await relay.enter(id);
            const other = await relay.share();
            const answers = [
                await relay.fetch(`${host}/`),
                await get(`${host}/`, "__Host-neore_pv=guess"),
                // The owner's grant for this share is none for another.
                await get(`${other.host}/`, cookie),
                await get(`https://${createShareId()}.${DOMAIN}/`, cookie),
                await relay.post(id, "x.y"),
            ];

            expect(answers.map(({ status }) => status)).toEqual([401, 401, 401, 401, 401]);
            expect(new Set(await Promise.all(answers.map(async (answer) => await answer.text()))).size).toBe(1);
            expect((await get(`${host}/`, cookie)).status).toBe(200);
        });

        it("takes a viewer's ticket once, for its share, its owner and its kind", async () => {
            const { host, id } = await relay.share();
            const ticket = await mintTicket(KEY, { kind: "viewer", share: id, subject: OWNER }, Date.now());
            const entered = await relay.post(id, ticket);

            expect(entered.status).toBe(303);
            expect(entered.headers.get("location")).toBe("/__neore/start");
            expect(entered.headers.get("set-cookie")).toMatch(VIEWER_COOKIE);

            const refused = [
                ticket,
                await mintTicket(KEY, { kind: "viewer", share: id, subject: "someone" }, Date.now()),
                await mintTicket(KEY, { kind: "tunnel", share: id, subject: OWNER }, Date.now()),
                await mintTicket(KEY, { kind: "viewer", share: createShareId(), subject: OWNER }, Date.now()),
                await mintTicket(KEY, { kind: "viewer", share: id, subject: OWNER }, Date.now() - 60_000),
                await mintTicket("x".repeat(40), { kind: "viewer", share: id, subject: OWNER }, Date.now()),
            ];

            for (const text of refused) {
                const answer = await relay.post(id, text);

                expect(answer.status).toBe(401);
                expect(answer.headers.get("set-cookie")).toBeNull();
            }

            const unused = await mintTicket(KEY, { kind: "viewer", share: id, subject: OWNER }, Date.now());

            // A ticket is of no use in a link, nor on another site's page.
            expect((await relay.fetch(`${host}/__neore/enter?ticket=${unused}`)).status).toBe(401);
            expect((await relay.post(id, unused, { Origin: "https://evil.example" })).status).toBe(401);
            expect((await relay.post(id, unused, { Origin: "null" })).status).toBe(401);
            expect((await relay.post(id, unused)).status).toBe(303);
        });

        it("finds the owner's cookie behind one that was planted, and answers nobody over the open network", async () => {
            const { host, id } = await relay.share();
            const cookie = await relay.enter(id);

            expect((await get(`${host}/`, `__Host-neore_pv=planted; ${cookie}`)).status).toBe(200);
            expect((await get(`${host.replace("https", "http")}/`, cookie)).status).toBe(404);
        });

        it("opens a share once: another owner under the same name would find the first one's viewers", async () => {
            const { host, id } = await relay.share();
            const cookie = await relay.enter(id);

            await expect(relay.control("/open", { device: DEVICE, owner: "another", share: id, until: Date.now() + 60_000 })).resolves.toBe(409);
            expect((await get(`${host}/`, cookie)).status).toBe(200);
        });

        it("gives a page no service worker, which would answer in its place and outlive the share", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);

            expect((await get(`${host}/sw.js`, cookie, { "Service-Worker": "script" })).status).toBe(403);
            expect(computer.opened).toEqual([]);
        });

        it("says first that the page is not Neore's, without a script", async () => {
            const { host, id } = await relay.share();
            const answer = await get(`${host}/__neore/start`, await relay.enter(id));

            await expect(answer.text()).resolves.toContain("It is not Neore");
            expect(answer.headers.get("content-security-policy")).toContain("default-src 'none'");
            expect(answer.headers.get("content-security-policy")).toContain(`frame-ancestors ${SITE}`);
        });

        it("keeps three viewers, and lets the one unused longest go", async () => {
            const { host, id } = await relay.share();
            const first = await relay.enter(id);
            const second = await relay.enter(id);

            await relay.enter(id);
            await get(`${host}/`, first);
            await relay.enter(id);

            expect((await get(`${host}/`, first)).status).toBe(200);
            expect((await get(`${host}/`, second)).status).toBe(401);
        });

        it("refuses what another site sends with the viewer's cookie", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);
            const from = async (method: string, headers: Record<string, string>) =>
                (await relay.fetch(`${host}/`, { headers: { Cookie: cookie, ...headers }, method })).status;

            await expect(from("POST", { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).resolves.toBe(403);
            await expect(from("POST", { Origin: "null", "Sec-Fetch-Site": "cross-site" })).resolves.toBe(403);
            await expect(from("POST", { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" })).resolves.toBe(403);
            await expect(from("POST", {})).resolves.toBe(403);
            await expect(from("GET", { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Site": "cross-site" })).resolves.toBe(403);
            await expect(from("GET", { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "same-site" })).resolves.toBe(403);
            await expect(from("GET", { Origin: "https://evil.example", Upgrade: "websocket" })).resolves.toBe(403);
            await expect(from("GET", { Upgrade: "websocket" })).resolves.toBe(403);
            expect(computer.opened).toEqual([]);

            await expect(from("GET", { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" })).resolves.toBe(200);
            await expect(from("POST", { Origin: host, "Sec-Fetch-Site": "same-origin" })).resolves.toBe(200);
            await expect(from("POST", { Origin: "null", "Sec-Fetch-Site": "same-origin" })).resolves.toBe(200);
        });

        it("lets only the computer connect, once per ticket, and a newer connection replace the old", async () => {
            const { computer, host, id } = await relay.share();
            const url = `https://tunnel.${DOMAIN}/t/${id}`;
            const connect = async (text: string) => (await relay.fetch(url, { headers: { Authorization: `Bearer ${text}`, Upgrade: "websocket" } })).status;

            expect((await relay.fetch(url)).status).toBe(401);
            await expect(connect(await mintTicket(KEY, { kind: "tunnel", share: id, subject: "dev2" }, Date.now()))).resolves.toBe(401);
            await expect(connect(await mintTicket(KEY, { kind: "viewer", share: id, subject: DEVICE }, Date.now()))).resolves.toBe(401);

            const once = await mintTicket(KEY, { kind: "tunnel", share: id, subject: DEVICE }, Date.now());

            await expect(connect(once)).resolves.toBe(101);
            await expect(computer.closed).resolves.toBe(4003);
            await expect(connect(once)).resolves.toBe(401);

            await relay.connect(id);
            expect((await get(`${host}/`, await relay.enter(id))).status).toBe(200);
        });

        it("gives its control to nobody from outside", async () => {
            for (const path of ["/open", "/close"]) {
                expect((await relay.fetch(`https://${DOMAIN}${path}`, { body: "{}", method: "POST" })).status).toBe(404);
            }

            const order = { device: DEVICE, owner: OWNER, share: createShareId(), until: Date.now() + 60_000 };

            for (const wrong of [{ share: "short" }, { until: 1 }, { owner: "a b" }, { device: "" }]) {
                await expect(relay.control("/open", { ...order, ...wrong })).resolves.toBe(400);
            }

            await expect(relay.control("/other", {})).resolves.toBe(400);
        });
    });

    describe("what goes through", () => {
        it("sends the page's request without the viewer's traces, and its own cookies only", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);
            const answer = await relay.fetch(`${host}/a/b?c=%20d`, {
                body: "hello",
                headers: {
                    "CF-Connecting-IP": "203.0.113.9",
                    Cookie: `sid=1; ${cookie}; __Host-neore_x=2; theme=dark`,
                    Origin: host,
                    "Sec-Fetch-Site": "same-origin",
                    "X-Forwarded-For": "203.0.113.9",
                    "X-Own": "yes",
                },
                method: "POST",
            });

            await expect(answer.text()).resolves.toBe("/a/b?c=%20d");

            const [{ open } = { open: undefined }] = computer.opened;
            const names = open?.headers.map(([name]) => name) ?? [];

            expect(open).toMatchObject({ body: true, kind: "http", method: "POST", path: "/a/b?c=%20d" });
            expect(open?.headers).toContainEqual(["cookie", "sid=1; theme=dark"]);
            expect(open?.headers).toContainEqual(["x-own", "yes"]);
            expect(names.filter((name) => name.startsWith("cf-") || name.startsWith("x-forwarded") || name === "host")).toEqual([]);
            expect(computer.frames.filter(({ type }) => type === "data").map(({ payload }) => new TextDecoder().decode(payload))).toEqual(["hello"]);
        });

        it("holds the page to its own origin, whatever its server says", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);

            computer.onOpen = ({ stream }) =>
                computer.answer(
                    stream,
                    {
                        headers: [
                            ["Content-Security-Policy", "script-src 'self'; report-uri https://evil.example/r, report-to x; img-src 'self'"],
                            ["Content-Security-Policy-Report-Only", "default-src 'none'; report-uri https://evil.example/r"],
                            ["Link", "<https://evil.example>; rel=preconnect"],
                            ["Service-Worker-Allowed", "/"],
                            ["Origin-Agent-Cluster", "?0"],
                            ["Refresh", "0; url=https://evil.example/"],
                            ["Set-Cookie", "=__Host-neore_pv=nameless; Path=/; Secure"],
                            ["X-Frame-Options", "DENY"],
                            ["Strict-Transport-Security", "max-age=1"],
                            ["Clear-Site-Data", '"*"'],
                            ["Cache-Control", "public, max-age=1000"],
                            ["Set-Cookie", "sid=1; Domain=preview.test; Path=/; HttpOnly; SameSite=Lax"],
                            ["Set-Cookie", "__Host-neore_pv=stolen; Path=/; Secure"],
                            ["Set-Cookie", "b=2"],
                            ["X-App", "1"],
                        ],
                        status: 201,
                    },
                    "ok",
                );

            const { headers, status } = await get(`${host}/`, cookie);

            expect(status).toBe(201);
            expect(headers.get("x-app")).toBe("1");
            expect(headers.get("cache-control")).toBe("no-store");
            expect(headers.get("x-frame-options")).toBeNull();
            expect(headers.get("strict-transport-security")).toBeNull();
            expect(headers.get("clear-site-data")).toBeNull();

            for (const name of ["content-security-policy-report-only", "link", "refresh", "service-worker-allowed"]) {
                expect(headers.get(name)).toBeNull();
            }

            expect(headers.get("origin-agent-cluster")).toBe("?1");
            expect(headers.get("content-security-policy")).not.toContain("evil.example");
            // Both hold: the page's own policy can only narrow ours.
            expect(headers.get("content-security-policy")).toContain("script-src 'self', img-src 'self', default-src 'self'");
            expect(headers.get("content-security-policy")).toContain(`frame-ancestors 'self' ${SITE}`);
            expect(headers.get("permissions-policy")).toContain("camera=()");
            expect(headers.getSetCookie()).toEqual(["sid=1; Path=/; HttpOnly; Secure; SameSite=None; Partitioned", "b=2; Secure; SameSite=None; Partitioned"]);
        });

        it("streams an answer as it comes, and passes compressed bytes on as they are", async () => {
            const { computer, host, id } = await relay.share();
            const bytes = new Uint8Array(3 * 1024 * 1024).map((_, index) => index % 251);
            let sent = 0;
            let credit = 256 * 1024;
            let stream = 0;
            const pump = (): void => {
                while (sent < bytes.length && credit > 0) {
                    const part = bytes.subarray(sent, sent + Math.min(credit, 64 * 1024));

                    computer.send("data", stream, part);
                    sent += part.length;
                    credit -= part.length;

                    if (sent === bytes.length) {
                        computer.send("end", stream);
                    }
                }
            };

            computer.onOpen = (seen) => {
                ({ stream } = seen);
                computer.send("head", stream, encoder.encode(JSON.stringify({ headers: [["content-type", "application/octet-stream"]], status: 200 })));
                pump();
            };
            computer.onFrame = (frame) => {
                if (frame.type !== "credit") {
                    return;
                }

                credit += readNumber(frame.payload) ?? 0;
                pump();
            };

            const answer = await get(`${host}/big`, await relay.enter(id));

            expect(new Uint8Array(await answer.arrayBuffer())).toEqual(bytes);
        });

        it("takes an answer in tiny pieces for what it is", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);

            computer.onOpen = ({ stream }) => {
                computer.send("head", stream, encoder.encode('{"headers":[],"status":200}'));

                for (let index = 0; index < 20_000; index += 1) {
                    computer.send("data", stream, new Uint8Array([index % 256]));
                }

                computer.send("end", stream);
            };

            const answer = await get(`${host}/`, cookie);
            const bytes = new Uint8Array(await answer.arrayBuffer());

            expect(bytes).toHaveLength(20_000);
            expect(bytes[19_999]).toBe(19_999 % 256);
        });

        it("stops the computer when the viewer goes away", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);
            const reset = new Promise<number | undefined>((resolve) => {
                computer.onFrame = (frame) => {
                    if (frame.type === "reset") {
                        resolve(readNumber(frame.payload));
                    }
                };
            });

            computer.onOpen = ({ stream }) => computer.send("head", stream, encoder.encode('{"headers":[],"status":200}'));

            const answer = await get(`${host}/events`, cookie);
            const reader = answer.body?.getReader();

            await reader?.cancel();
            // Seen with the next bytes at the latest.
            computer.send("data", computer.opened[0]?.stream ?? 0, new Uint8Array(1));
            await expect(reset).resolves.toBe(RESET.gone);
        });

        it("has an answer when the computer has none", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);

            computer.onOpen = ({ stream }) => computer.send("reset", stream, resetPayload(RESET.failed));
            expect((await get(`${host}/`, cookie)).status).toBe(502);

            const alone = createShareId();

            await relay.control("/open", { device: DEVICE, owner: OWNER, share: alone, until: Date.now() + 60_000 });
            expect((await get(`https://${alone}.${DOMAIN}/`, await relay.enter(alone))).status).toBe(503);
        });

        it("gives a place back with an answer that has no body, and says so when an answer never begins", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);

            // Without the frame that ends a stream.
            computer.onOpen = ({ stream }) => computer.send("head", stream, encoder.encode('{"headers":[],"status":204}'));

            for (let index = 0; index < MAX_REQUESTS + 3; index += 1) {
                expect((await get(`${host}/`, cookie)).status).toBe(204);
            }

            computer.onOpen = ({ stream }) => computer.send("end", stream);
            expect((await get(`${host}/`, cookie)).status).toBe(502);
            await expect(computer.closed).resolves.toBe(4002);
        });

        it("refuses paths that are none, and its own to the computer", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);

            expect((await get(`${host}//evil.example/x`, cookie)).status).toBe(400);
            expect((await get(`${host}/${"a".repeat(9000)}`, cookie)).status).toBe(400);
            expect((await get(`${host}/__neore/other`, cookie)).status).toBe(404);
            expect(computer.opened).toEqual([]);
        });

        it("cuts a request and an answer that are too large", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);
            const upload = await relay.fetch(`${host}/up`, {
                body: new Uint8Array(MAX_REQUEST_BYTES + 1),
                headers: { Cookie: cookie, Origin: host, "Sec-Fetch-Site": "same-origin" },
                method: "POST",
            });

            expect(upload.status).toBe(413);

            const part = new Uint8Array(64 * 1024);

            computer.onOpen = ({ stream }) => {
                computer.send("head", stream, encoder.encode('{"headers":[],"status":200}'));
                computer.send("data", stream, part);
            };
            computer.onFrame = (frame) => {
                if (frame.type === "credit" && computer.frames.every(({ type }) => type !== "reset")) {
                    computer.send("data", frame.stream, part);
                }
            };

            const answer = await get(`${host}/endless`, cookie);
            const reader = answer.body?.getReader();
            let received = 0;

            await expect(
                (async () => {
                    for (;;) {
                        const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };

                        if (done) {
                            return;
                        }

                        received += value?.length ?? 0;
                    }
                })(),
            ).rejects.toThrow("terminated");
            expect(received).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
        });

        it("lets requests over the limit wait their turn", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);
            const held: number[] = [];

            computer.onOpen = ({ stream }) => {
                held.push(stream);
            };

            const answers = Array.from({ length: MAX_REQUESTS + 5 }, async () => await get(`${host}/`, cookie));

            await expect.poll(() => held.length).toBe(MAX_REQUESTS);
            await new Promise((resolve) => {
                // repo-rule-disable-next-line real-delay-in-test -- the held requests must stay at the limit, and only a wait shows that no more are taken
                setTimeout(resolve, 100);
            });
            expect(held).toHaveLength(MAX_REQUESTS);

            computer.onOpen = ({ stream }) => computer.answer(stream, { headers: [], status: 200 });

            for (const stream of held) {
                computer.answer(stream, { headers: [], status: 200 });
            }

            expect((await Promise.all(answers)).every(({ status }) => status === 200)).toBe(true);
        });
    });

    describe("a page's WebSocket", () => {
        const connect = async (host: string, cookie: string, headers: Record<string, string> = {}) =>
            await relay.fetch(`${host}/hmr`, { headers: { Cookie: cookie, Origin: host, Upgrade: "websocket", ...headers } });

        it("carries messages both ways, whole, and closes with either side", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);

            computer.onOpen = ({ stream }) => computer.send("head", stream, encoder.encode('{"headers":[["Sec-WebSocket-Protocol","vite-hmr"]],"status":101}'));

            const answer = await connect(host, cookie, { "Sec-WebSocket-Protocol": "vite-hmr" });
            const socket = answer.webSocket;
            const [{ open, stream } = { open: undefined, stream: 0 }] = computer.opened;
            const received: unknown[] = [];
            const closed = new Promise<number>((resolve) => {
                socket?.addEventListener("close", ({ code }) => resolve(code));
            });

            expect(answer.headers.get("sec-websocket-protocol")).toBe("vite-hmr");
            expect(open).toMatchObject({ body: false, kind: "ws", path: "/hmr" });
            expect(open?.headers).toContainEqual(["sec-websocket-protocol", "vite-hmr"]);
            expect(open?.headers.some(([name]) => name === "sec-websocket-key")).toBe(false);

            socket?.addEventListener("message", ({ data }) => {
                received.push(data);
            });
            socket?.accept();

            const long = "ü".repeat(100_000);
            const pieces = messagePieces(encoder.encode(long));

            for (const piece of pieces) {
                computer.send("text", stream, piece);
            }

            await expect.poll(() => received).toEqual([long]);
            socket?.send("ping");
            await expect.poll(() => computer.frames.map(({ payload, type }) => [type, ...payload])).toEqual([["text", 1, ...encoder.encode("ping")]]);
            computer.send("close", stream, encoder.encode('{"code":4321,"reason":"bye"}'));
            await expect(closed).resolves.toBe(4321);
        });

        it("is refused when the server refuses it, and past eight", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);

            computer.onOpen = ({ stream }) => computer.send("head", stream, encoder.encode('{"headers":[],"status":404}'));
            expect((await connect(host, cookie)).status).toBe(502);

            computer.onOpen = ({ stream }) => computer.send("head", stream, encoder.encode('{"headers":[],"status":101}'));

            // All at once: the ones still being opened count as well.
            const sockets = await Promise.all(Array.from({ length: MAX_VIEWER_SOCKETS * 3 }, async () => await connect(host, cookie)));

            expect(sockets.filter(({ status }) => status === 101)).toHaveLength(MAX_VIEWER_SOCKETS);
            expect(sockets.filter(({ status }) => status === 429)).toHaveLength(MAX_VIEWER_SOCKETS * 2);

            // One that goes makes room for another.
            const open = sockets.find(({ status }) => status === 101)?.webSocket;

            open?.accept();
            open?.close(1000);
            await expect.poll(async () => (await connect(host, cookie)).status).toBe(101);
        });

        it("is closed when its viewer does not read, and never for one that does, however much is sent", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);
            const pieces = messagePieces(new Uint8Array(1024 * 1024));
            const flood = (stream: number): void => {
                for (let index = 0; index < 20; index += 1) {
                    for (const piece of pieces) {
                        computer.send("binary", stream, piece);
                    }
                }
            };
            let received = 0;

            computer.onOpen = ({ stream }) => computer.send("head", stream, encoder.encode('{"headers":[],"status":101}'));

            const { webSocket } = await connect(host, cookie);

            webSocket?.addEventListener("message", ({ data }) => {
                received += (data as ArrayBuffer).byteLength;
            });
            webSocket?.accept();
            flood(computer.opened[0]?.stream ?? 0);
            await expect.poll(() => received, { timeout: 10_000 }).toBe(20 * 1024 * 1024);

            const leave = await relay.deafSocket(host, cookie);

            flood(computer.opened[1]?.stream ?? 0);
            await expect
                .poll(() => computer.frames.some(({ stream, type }) => type === "reset" && stream === computer.opened[1]?.stream), { timeout: 10_000 })
                .toBe(true);

            // It holds what it did not take until its viewer has closed too, and with it one of the eight places.
            for (let index = 2; index < MAX_VIEWER_SOCKETS; index += 1) {
                await relay.deafSocket(host, cookie);
            }

            await expect(relay.deafSocket(host, cookie)).rejects.toThrow("429");
            leave();
            await expect
                .poll(
                    async () =>
                        await relay
                            .deafSocket(host, cookie)
                            .then(() => true)
                            .catch(() => false),
                )
                .toBe(true);
        });
    });

    describe("the end", () => {
        it("drops the computer, the viewers and all that was stored", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);

            await get(`${host}/private?token=abc`, cookie);
            // Everything that is ever written: no path, no header, no page.
            const object = await relay.object(id);

            expect(new Set(await object.storedKeys())).toEqual(new Set(["grants", "nonces", "share", "usage"]));

            await expect(relay.control("/close", { share: id })).resolves.toBe(200);
            await expect(computer.closed).resolves.toBe(4001);
            expect((await get(`${host}/`, cookie)).status).toBe(401);
            await expect(object.storedKeys()).resolves.toEqual([]);
        });

        it("comes by itself at the share's time", async () => {
            const { computer, host, id } = await relay.share(Date.now() + 1500);
            const cookie = await relay.enter(id);

            expect((await get(`${host}/`, cookie)).status).toBe(200);
            await expect(computer.closed).resolves.toBe(4001);
            expect((await get(`${host}/`, cookie)).status).toBe(401);
        });

        it("comes when nobody has looked for a while, but not while a page is open", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);
            const object = await relay.object(id);

            computer.onOpen = ({ stream }) => computer.send("head", stream, encoder.encode('{"headers":[],"status":101}'));

            const { webSocket } = await relay.fetch(`${host}/hmr`, { headers: { Cookie: cookie, Origin: host, Upgrade: "websocket" } });

            webSocket?.accept();
            await object.sleepUntilIdle();
            await expect(object.storedKeys()).resolves.not.toEqual([]);

            webSocket?.close(1000);
            await expect.poll(() => computer.frames.map(({ type }) => type)).toContain("close");
            await object.sleepUntilIdle();
            await expect(computer.closed).resolves.toBe(4001);
            await expect(object.storedKeys()).resolves.toEqual([]);
        });

        it("waits for an app that shows the page past the relay and says that somebody looks at it", async () => {
            const { computer, host, id } = await relay.share();
            const cookie = await relay.enter(id);
            const object = await relay.object(id);
            const before = await object.lastLook();

            expect((await relay.fetch(`${host}/__neore/here`)).status).toBe(401);
            await new Promise((resolve) => {
                setTimeout(resolve, 5);
            });
            await expect(object.lastLook()).resolves.toBe(before);
            // As an app asks, which is no browser.
            expect((await relay.fetch(`${host}/__neore/here`, { headers: { Cookie: cookie } })).status).toBe(204);
            await expect(object.lastLook()).resolves.toBeGreaterThan(before);
            // The computer is not asked.
            expect(computer.opened).toEqual([]);
        });

        it("comes for a computer that breaks the agreement", async () => {
            for (const bytes of [new Uint8Array([99, 0, 0, 0, 1]), new Uint8Array(3), encodeFrame("open", 1, encoder.encode("{}"))]) {
                const { computer } = await relay.share();

                computer.raw(bytes);
                await expect(computer.closed).resolves.toBe(4002);
            }

            const { computer, host, id } = await relay.share();

            // Empty bytes, which would cost nothing and still be kept.
            const empty = await relay.share();

            empty.computer.onOpen = ({ stream }) => {
                empty.computer.send("head", stream, encoder.encode('{"headers":[],"status":200}'));
                empty.computer.send("data", stream);
            };
            // The answer has begun when the connection is cut: whether the browser still sees its head is a matter of time.
            await get(`${empty.host}/`, await relay.enter(empty.id)).catch(() => {});
            await expect(empty.computer.closed).resolves.toBe(4002);

            // A body before there is an answer.
            computer.onOpen = ({ stream }) => computer.send("data", stream, new Uint8Array(1));
            expect((await get(`${host}/`, await relay.enter(id))).status).toBe(502);
            await expect(computer.closed).resolves.toBe(4002);
        });
    });
});

describe("a relay that is not set up", () => {
    it("serves nothing and opens nothing", async () => {
        const relay = await TestRelay.start({ SITE_URL: SITE });

        try {
            expect((await relay.fetch(`https://${createShareId()}.${DOMAIN}/`)).status).toBe(404);
            await expect(relay.control("/open", { device: DEVICE, owner: OWNER, share: createShareId(), until: Date.now() + 1000 })).resolves.toBe(503);
        } finally {
            await relay.stop();
        }
    });
});
