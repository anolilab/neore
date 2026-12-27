/**
 * The gateway token of a web-started session (`gateway-token.ts`): the two signed requests (what is signed and sent, a fresh `mintId` every attempt, what
 * each outcome means) and the state that owes a revoke until the backend has answered it, across a quit.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GatewayRequests, GatewayTokenOptions, MintOutcome } from "./gateway-token";
import { gatewayRequests, GatewayTokens, MINT_TIMEOUT_MS, REVOKE_TIMEOUT_MS, spawnPlanWith } from "./gateway-token";

/** Obviously fake. */
const TOKEN = "gk_test_planted";

interface Sent {
    body: { payload: string; signature: string };
    init: RequestInit;
    url: string;
}

const harness = (answer: () => Response | Promise<Response>, overrides: Partial<GatewayTokenOptions> = {}) => {
    const sent: Sent[] = [];
    const logged: string[] = [];
    const options: GatewayTokenOptions = {
        deviceId: () => "device-1",
        endpoint: new URL("https://backend.test/hosts/ingest"),
        fetch: async (input, init) => {
            sent.push({ body: JSON.parse(String(init?.body)) as Sent["body"], init: init ?? {}, url: String(input) });

            return await answer();
        },
        log: (message) => {
            logged.push(message);
        },
        now: () => 1_700_000_000_000,
        sign: (payload) => `signed:${payload.length}`,
        ...overrides,
    };

    return { logged, requests: gatewayRequests(options), sent };
};

const minted = (): Response => Response.json({ budget: 5, expiresAt: 1, token: TOKEN }, { status: 200 });

describe("the mint request", () => {
    it("is a turn-domain payload for the session and folder, signed by the core, posted beside the ingest, and answers the token", async () => {
        const { requests, sent } = harness(minted);

        await expect(requests.mint("session-1", "folder-1")).resolves.toEqual({ outcome: "token", token: TOKEN });

        expect(sent).toHaveLength(1);
        expect(sent[0]?.url).toBe("https://backend.test/hosts/gateway-token");
        expect(sent[0]?.init.method).toBe("POST");
        // A redirect would resend the signed body elsewhere.
        expect(sent[0]?.init.redirect).toBe("error");

        const payload = JSON.parse(sent[0]?.body.payload ?? "{}") as Record<string, unknown>;

        expect(payload).toMatchObject({ check: "gateway_mint", deviceId: "device-1", folderId: "folder-1", issuedAt: 1_700_000_000_000, kind: "turn", sessionId: "session-1", v: 1 });
        expect(typeof payload.mintId).toBe("string");
        expect(payload.mintId).not.toBe("");
        expect(sent[0]?.body.signature).toBe(`signed:${sent[0]?.body.payload.length}`);
        // The body is the payload and its signature, nothing else: no token field and nothing the person typed.
        expect(Object.keys(sent[0]?.body ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual(["payload", "signature"]);
    });

    it("carries a fresh mintId on every attempt, since a retry with the same one is refused as replayed for ever", async () => {
        const { requests, sent } = harness(minted);

        await requests.mint("session-1", "folder-1");
        await requests.mint("session-1", "folder-1");
        await requests.mint("session-1", "folder-1");

        const ids = sent.map((request) => (JSON.parse(request.body.payload) as { mintId: string }).mintId);

        expect(new Set(ids).size).toBe(3);
    });

    it.each([
        ["a refusal", () => Response.json({ error: "no_credit" }, { status: 403 }), "none"],
        ["a replay", () => Response.json({ error: "replayed" }, { status: 403 }), "none"],
        ["a rate limit", () => Response.json({ error: "rate_limited" }, { status: 429 }), "none"],
        ["a gateway that is down (the backend gave the row up itself)", () => Response.json({ error: "gateway_unavailable" }, { status: 502 }), "none"],
        ["a request the backend could not read", () => Response.json({ error: "malformed" }, { status: 400 }), "none"],
        ["an error of the backend's own, which may have recorded the row first", () => new Response("boom", { status: 500 }), "unknown"],
        ["a body that is not a token", () => Response.json({ token: "not a token" }, { status: 200 }), "unknown"],
        ["an answer with no token", () => Response.json({ budget: 5 }, { status: 200 }), "unknown"],
        ["a body that is not JSON", () => new Response("<html>", { status: 200 }), "unknown"],
        ["a connection that fails after the request went out", () => Promise.reject(new TypeError("fetch failed")), "unknown"],
    ] as [string, () => Response | Promise<Response>, MintOutcome["outcome"]][])("on %s the start goes on without the route (no throw, one attempt): %s", async (_name, answer, outcome) => {
        const { requests, sent } = harness(answer);

        await expect(requests.mint("session-1", "folder-1")).resolves.toEqual({ outcome });
        expect(sent).toHaveLength(1);
    });

    it("makes no request when the computer is not paired or the core will not sign", async () => {
        const unpaired = harness(minted, { deviceId: () => undefined });

        await expect(unpaired.requests.mint("session-1", "folder-1")).resolves.toEqual({ outcome: "none" });
        expect(unpaired.sent).toEqual([]);

        const unsigned = harness(minted, {
            sign: () => {
                throw new Error("the pairing is gone");
            },
        });

        await expect(unsigned.requests.mint("session-1", "folder-1")).resolves.toEqual({ outcome: "none" });
        expect(unsigned.sent).toEqual([]);
    });

    it("logs a fixed reason word and never the token, a body or an error message", async () => {
        const refused = harness(() => Response.json({ error: "no_credit", token: TOKEN }, { status: 403 }));

        await refused.requests.mint("session-1", "folder-1");
        expect(refused.logged).toEqual(["[neore-desktop] no gateway token for session session-1: no_credit"]);

        // A reason that is not a lower-case word is not echoed.
        const hostile = harness(() => Response.json({ error: `Bearer ${TOKEN} <script>` }, { status: 403 }));

        await hostile.requests.mint("session-1", "folder-1");
        expect(hostile.logged.join("\n")).not.toContain(TOKEN);
        expect(hostile.logged.join("\n")).toContain("status 403");

        const failing = harness(() => Promise.reject(new Error(`could not reach with ${TOKEN}`)));

        await failing.requests.mint("session-1", "folder-1");
        expect(failing.logged.join("\n")).not.toContain(TOKEN);

        // Even a good answer logs nothing.
        const good = harness(minted);

        await good.requests.mint("session-1", "folder-1");
        expect(good.logged).toEqual([]);
    });

    it("reads no body it does not need, so a refused answer does not hold its connection", async () => {
        const cancel = vi.fn(async () => {});
        const { requests } = harness(() => {
            const response = new Response("x", { status: 500 });

            Object.defineProperty(response, "body", { value: { cancel } });

            return response;
        });

        await requests.mint("session-1", "folder-1");
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("gives up on a backend that never answers after the mint deadline, and the outcome is unknown (the request went out)", async () => {
        const deadlines: number[] = [];

        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
            deadlines.push(ms);

            const controller = new AbortController();

            queueMicrotask(() => {
                controller.abort(new DOMException("timed out", "TimeoutError"));
            });

            return controller.signal;
        });

        // The slow backend: nothing answers until the request is aborted.
        const hung = harness(() => new Promise<Response>(() => {}), {
            fetch: async (_input, init) =>
                await new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => {
                        reject(init.signal?.reason);
                    });
                }),
        });

        await expect(hung.requests.mint("session-1", "folder-1")).resolves.toEqual({ outcome: "unknown" });
        await expect(hung.requests.revoke("session-1")).resolves.toBe(false);
        expect(deadlines).toEqual([MINT_TIMEOUT_MS, REVOKE_TIMEOUT_MS]);
        expect(MINT_TIMEOUT_MS).toBe(8000);
        vi.restoreAllMocks();
    });
});

describe("the plan the core makes for a start", () => {
    const core = () => {
        const calls: unknown[][] = [];

        return {
            calls,
            core: {
                acpSpawnPlanAsync: async (...args: unknown[]) => {
                    calls.push(args);

                    return JSON.stringify({ cwd: "/work" });
                },
            } as Parameters<typeof spawnPlanWith>[0],
        };
    };

    it("is asked with the token and the build's address when a mint gave one, and with neither otherwise", async () => {
        const withToken = core();

        await expect(spawnPlanWith(withToken.core, "neore", "/work", { token: TOKEN, url: "https://gateway.test" })).resolves.toEqual({ cwd: "/work" });
        expect(withToken.calls).toEqual([["neore", "/work", TOKEN, "https://gateway.test"]]);

        const without = core();

        await spawnPlanWith(without.core, "neore", null);
        // The call it always was: no token argument at all.
        expect(without.calls).toEqual([["neore", null]]);
    });
});

describe("the revoke request", () => {
    it("is a turn-domain payload naming the session, signed by the core, posted to the revoke route, and answered when the backend said anything final", async () => {
        const { requests, sent } = harness(() => Response.json({ revoked: 1 }, { status: 200 }));

        await expect(requests.revoke("session-1")).resolves.toBe(true);

        expect(sent).toHaveLength(1);
        expect(sent[0]?.url).toBe("https://backend.test/hosts/gateway-token/revoke");
        expect(sent[0]?.init.redirect).toBe("error");
        expect(JSON.parse(sent[0]?.body.payload ?? "{}")).toMatchObject({ check: "gateway_revoke", deviceId: "device-1", kind: "turn", sessionId: "session-1", v: 1 });
        expect(sent[0]?.body.signature).toBe(`signed:${sent[0]?.body.payload.length}`);
    });

    it.each([
        ["a refusal the backend will not change", () => Response.json({ error: "malformed" }, { status: 400 }), true],
        ["a session the backend does not know", () => new Response("no", { status: 404 }), true],
        ["a 401 for a pairing the backend dropped or a skewed clock", () => new Response("no", { status: 401 }), false],
        ["a rate limit", () => new Response("slow down", { status: 429 }), false],
        ["a backend that is down", () => new Response("down", { status: 503 }), false],
        ["a network failure", () => Promise.reject(new TypeError("fetch failed")), false],
    ] as [string, () => Response | Promise<Response>, boolean][])("on %s says whether to send it again (answered: %s) and never throws", async (_name, answer, answered) => {
        const { requests } = harness(answer);

        await expect(requests.revoke("session-1")).resolves.toBe(answered);
    });

    it("is not answered when the core can no longer sign (an unpair), and sends nothing when not paired", async () => {
        const unsigned = harness(minted, {
            sign: () => {
                throw new Error("the pairing is gone");
            },
        });

        await expect(unsigned.requests.revoke("session-1")).resolves.toBe(false);

        const unpaired = harness(minted, { deviceId: () => undefined });

        await expect(unpaired.requests.revoke("session-1")).resolves.toBe(false);
        expect(unpaired.sent).toEqual([]);
    });
});

describe("the revokes owed", () => {
    let folder: string;
    let file: string;

    beforeEach(() => {
        folder = mkdtempSync(path.join(tmpdir(), "neore-gateway-owed-"));
        file = path.join(folder, "owed.json");
    });

    afterEach(() => {
        rmSync(folder, { force: true, recursive: true });
    });

    interface Rig {
        mint: ReturnType<typeof vi.fn<GatewayRequests["mint"]>>;
        revoke: ReturnType<typeof vi.fn<GatewayRequests["revoke"]>>;
        timers: { cancelled: boolean; ms: number; run: () => void }[];
        tokens: GatewayTokens;
    }

    const rig = (overrides: { clock?: () => number; mint?: GatewayRequests["mint"]; revoke?: GatewayRequests["revoke"] } = {}): Rig => {
        const granted = async (): Promise<MintOutcome> => {
            return { outcome: "token", token: TOKEN };
        };
        const mint = vi.fn<GatewayRequests["mint"]>(overrides.mint ?? granted);
        const revoke = vi.fn<GatewayRequests["revoke"]>(overrides.revoke ?? (async () => true));
        const timers: Rig["timers"] = [];
        const tokens = new GatewayTokens({
            now: overrides.clock ?? (() => 1_700_000_000_000),
            requests: { mint, revoke },
            schedule: (run, ms) => {
                const timer = { cancelled: false, ms, run };

                timers.push(timer);

                return () => {
                    timer.cancelled = true;
                };
            },
            stateFile: file,
            url: "https://gateway.test",
        });

        return { mint, revoke, timers, tokens };
    };

    /** What a start does: the core's first plan says the route was chosen, and the mint follows. */
    const startOn = async (tokens: GatewayTokens, sessionId = "s1"): Promise<void> => {
        const ask = tokens.forStart({ folderId: "f1", sessionId });

        await ask?.plan(async () => ({ gatewayRoute: true }) as never, "neore", "/work");
    };

    const owedInFile = (): string[] => Object.keys((JSON.parse(readFileSync(file, "utf8")) as { sessions: Record<string, number> }).sessions);

    it("writes the session id (never the token) before the mint is sent, and clears it once the backend has answered the revoke", async () => {
        const mint = vi.fn<GatewayRequests["mint"]>(async () => {
            // The file is written before the request goes out: a quit in the middle of it still finds the session owed.
            expect(owedInFile()).toEqual(["s1"]);

            return { outcome: "token", token: TOKEN };
        });
        const { revoke, tokens } = rig({ mint });

        await startOn(tokens);
        expect(readFileSync(file, "utf8")).not.toContain(TOKEN);
        expect(owedInFile()).toEqual(["s1"]);

        tokens.release("s1");
        await vi.waitFor(() => expect(owedInFile()).toEqual([]));
        expect(revoke).toHaveBeenCalledTimes(1);
        expect(revoke).toHaveBeenCalledWith("s1");
    });

    it("keeps a revoke the backend has not answered, and sends it again until it has", async () => {
        const answers = [false, false, true];
        const { revoke, timers, tokens } = rig({ revoke: async () => answers.shift() ?? true });

        await startOn(tokens);
        tokens.release("s1");
        await vi.waitFor(() => expect(timers).toHaveLength(1));
        // Offline: still owed, in memory and in the file, and a retry is scheduled.
        expect(owedInFile()).toEqual(["s1"]);

        // A quit now does not send it a second time on top of the retry that is already scheduled.
        tokens.releaseAll();
        expect(revoke).toHaveBeenCalledTimes(1);

        timers[0]?.run();
        await vi.waitFor(() => expect(timers).toHaveLength(2));
        expect(timers[1]?.ms).toBeGreaterThan(timers[0]?.ms ?? 0);
        expect(owedInFile()).toEqual(["s1"]);

        timers[1]?.run();
        await vi.waitFor(() => expect(owedInFile()).toEqual([]));
        expect(revoke).toHaveBeenCalledTimes(3);
    });

    it("sends the revokes a quit left owed at the next launch, once paired, and drops what the token's own lifetime has covered", async () => {
        // The run that quit: the revoke goes out and the process is gone before the backend answers it.
        const first = rig({ revoke: async () => await new Promise<boolean>(() => {}) });

        await startOn(first.tokens, "s-quit");
        await startOn(first.tokens, "s-lost");
        first.tokens.releaseAll();
        expect(first.revoke).toHaveBeenCalledTimes(2);
        expect(owedInFile().toSorted((a, b) => a.localeCompare(b))).toEqual(["s-lost", "s-quit"]);

        // An entry from a day ago: its token expired on its own.
        writeFileSync(file, JSON.stringify({ sessions: { "s-lost": 1_700_000_000_000 - 24 * 60 * 60 * 1000, "s-quit": 1_700_000_000_000 - 60_000 } }));

        // The next launch, not paired yet: the revoke is not answered, then it is.
        let paired = false;
        const second = rig({ revoke: async () => paired });

        await second.tokens.ready();
        await vi.waitFor(() => expect(second.revoke).toHaveBeenCalledTimes(1));
        expect(second.revoke).toHaveBeenCalledWith("s-quit");
        expect(second.revoke).not.toHaveBeenCalledWith("s-lost");

        paired = true;
        second.tokens.kick();
        await vi.waitFor(() => expect(owedInFile()).toEqual([]));
        expect(second.revoke).toHaveBeenCalledTimes(2);
    });

    // A file the user may not read (root may read anything, and on Windows a mode only makes a file read-only, so there is nothing to refuse).
    it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("leaves a file it cannot read alone, and sends what it owed once it can be read", async () => {
        writeFileSync(file, JSON.stringify({ sessions: { "s-left": 1_700_000_000_000 - 60_000 } }));
        chmodSync(file, 0o000);

        const { revoke, tokens } = rig();

        await tokens.ready();
        await startOn(tokens);
        chmodSync(file, 0o600);

        // Nothing was written over it: it still names only what the earlier run owed.
        expect(owedInFile()).toEqual(["s-left"]);
        expect(revoke).not.toHaveBeenCalledWith("s-left");

        // The next write finds the file readable, takes in what an earlier run left in it, and sends the revoke for it.
        await startOn(tokens, "s2");

        await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith("s-left"));
        expect(owedInFile()).toContain("s2");
    });

    it("asks the backend to let go soon after a mint whose answer was lost, and keeps the revoke owed for the session's end", async () => {
        const { revoke, timers, tokens } = rig({
            mint: async () => {
                return { outcome: "unknown" };
            },
        });

        await startOn(tokens);
        expect(timers.map((timer) => timer.ms)).toEqual([15_000]);
        expect(revoke).not.toHaveBeenCalled();

        timers[0]?.run();
        expect(revoke).toHaveBeenCalledWith("s1");
        // Still owed: a mint that finished after that revoke is given back when the session ends.
        expect(owedInFile()).toEqual(["s1"]);
        tokens.release("s1");
        await vi.waitFor(() => expect(owedInFile()).toEqual([]));
        expect(revoke).toHaveBeenCalledTimes(2);
    });

    it("sends the revoke of a session no token was asked for: nothing", async () => {
        const { revoke, tokens } = rig();

        tokens.release("never-asked");
        tokens.releaseAll();
        await tokens.settleAll();
        expect(revoke).not.toHaveBeenCalled();
    });

    it("waits for the revokes of the sessions still live when the pairing is going", async () => {
        let answer!: () => void;
        const { revoke, tokens } = rig({
            revoke: async () =>
                await new Promise<boolean>((resolve) => {
                    answer = () => {
                        resolve(true);
                    };
                }),
        });

        await startOn(tokens);
        expect(tokens.live()).toEqual(["s1"]);

        let settled = false;
        const settling = (async () => {
            await tokens.settleAll();
            settled = true;
        })();

        await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
        expect(settled).toBe(false);
        answer();
        await settling;
        expect(tokens.live()).toEqual([]);
        expect(owedInFile()).toEqual([]);
    });

    it("keeps one ask per start, however often the plan is made again, and gives back a token the route no longer wants", async () => {
        const { mint, revoke, tokens } = rig();
        const ask = tokens.forStart({ folderId: "f1", sessionId: "s1" });
        const plans: (string | undefined)[] = [];
        let number = 0;
        const planOf = async (_key: string, _folder: string | null, gateway?: { token: string }) => {
            number += 1;
            plans.push(gateway?.token);

            // The route is chosen for the first two plans and unset for the third.
            return { gatewayRoute: number <= 2 } as never;
        };

        await ask?.plan(planOf, "neore", "/work");
        expect(ask?.grant).toEqual({ token: TOKEN, url: "https://gateway.test" });
        await ask?.plan(planOf, "neore", "/work");
        expect(mint).toHaveBeenCalledTimes(1);
        expect(plans).toEqual([undefined, TOKEN, TOKEN]);
        // The third plan (made with the held token) no longer chooses the route: the token is given back, and the start goes on without it.
        expect(ask?.grant).toBeUndefined();
        await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    });
});
