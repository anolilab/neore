/**
 * The two signed routes for a host session's gateway token (acp/gateway-token-http.ts): what the answer carries and nothing else does, what is refused
 * before anything is written, and the statuses the person's computer reads. The checks inside (who gets a token, the nonce, the budget) are proved
 * once, at the mint, in `gateway-token.test.ts`.
 */
/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakes, FOLDER, httpContext, issued, ledger, pair, registerModules, run, seedSession, setup, state, teardown } from "../../test/gateway-token-fixtures";
import type { Paired } from "../../test/gateway-token-fixtures";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.authHelpersMock(await importOriginal());
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.jobQueueMock(await importOriginal());
});
vi.mock("../lib/services", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.servicesMock(await importOriginal());
});
vi.mock("../lib/cross-shard", async () => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.crossShardMock();
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return await fixtures.internalMock(await importOriginal());
});

const { sha256Hex } = await import("../lib/crypto");
const { signDevicePayload } = await import("../devices/lib/signing");
const { resetFloodGuard, resetOwnerCache } = await import("./http");
const { hostGatewayMintHttpAction, hostGatewayRevokeHttpAction } = await import("./gateway-token-http");
const { HOST_TOKEN_CEILING_MICRODOLLARS } = await import("./lib/gateway-token");

const TOKEN_SHAPE = /^gk_[\da-f]{64}$/u;

let sequence = 0;

const send = async (action: typeof hostGatewayMintHttpAction, path: string, device: Paired, fields: Record<string, unknown>, secret = device.secret) => {
    const payload = JSON.stringify({ deviceId: device.deviceId, issuedAt: Date.now(), kind: "turn", v: 1, ...fields });
    const response = await action(
        httpContext(),
        new Request(`https://example.test${path}`, {
            body: JSON.stringify({ payload, signature: await signDevicePayload(secret, "turn", payload) }),
            method: "POST",
        }),
    );

    return { headers: response.headers, json: (await response.json()) as Record<string, any>, payload, status: response.status };
};

const mintRequest = async (device: Paired, fields: Record<string, unknown> = {}, secret?: string) => {
    sequence += 1;

    return await send(
        hostGatewayMintHttpAction,
        "/hosts/gateway-token",
        device,
        { check: "gateway_mint", folderId: FOLDER, mintId: `http-${String(sequence)}`, sessionId: "http-s", ...fields },
        secret,
    );
};

beforeEach(async () => {
    await setup();
    await registerModules();
    resetFloodGuard();
    resetOwnerCache();
});

afterEach(teardown);

describe("POST /hosts/gateway-token", () => {
    it("answers the token once, no-store, and the token is in no ledger row, gateway call, queued job, log or record", async () => {
        const device = await pair(state.owner);
        const logged: string[] = [];

        for (const method of ["debug", "error", "info", "log", "warn"] as const) {
            vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
                logged.push(parts.map(String).join(" "));
            });
        }

        await seedSession(device, "http-s");

        const answer = await mintRequest(device);

        expect(answer.status).toBe(200);
        expect(answer.headers.get("cache-control")).toBe("no-store");
        expect(answer.json.token).toMatch(TOKEN_SHAPE);
        expect(answer.json.budget).toBe(HOST_TOKEN_CEILING_MICRODOLLARS);

        const token = answer.json.token as string;
        const hash = await sha256Hex(token);

        // The gateway and the ledger know it by its hash, and nothing else carries the token.
        expect(issued()[0]?.body.keyHash).toBe(hash);
        expect((await ledger())[0]?.keyHash).toBe(hash);

        const everywhere = JSON.stringify([
            fakes.gatewayCalls,
            await ledger(),
            fakes.jobs,
            logged,
            await run(async (ctx) => await ctx.db.query("acpSessions").collect()),
        ]);

        expect(everywhere).not.toContain(token);
        expect(answer.payload).not.toContain(token);
    });

    it("refuses a bad signature, another device's secret, an unknown device and a payload that is not a mint, without writing anything", async () => {
        const device = await pair(state.owner);
        const other = await pair(state.other);

        await seedSession(device, "http-s");

        expect((await mintRequest(device, {}, other.secret)).status).toBe(401);
        expect((await mintRequest(device, { deviceId: "nobody" })).status).toBe(401);
        expect((await mintRequest(device, { check: "fork_hold" })).status).toBe(400);
        expect((await mintRequest(device, { folderId: undefined })).status).toBe(400);
        expect((await mintRequest(device, { mintId: "" })).status).toBe(400);
        expect(await ledger()).toEqual([]);
        expect(fakes.gatewayCalls).toEqual([]);
    });

    it("answers a refusal with its code and no token, and 429 past the per-device limit", async () => {
        const device = await pair(state.owner);

        const typed = await mintRequest(device, { sessionId: "typed-locally" });

        expect(typed).toMatchObject({ json: { error: "unknown_session" }, status: 403 });
        expect(JSON.stringify(typed.json)).not.toContain("gk_");

        for (let index = 0; index < 25; index += 1) {
            await mintRequest(device, { sessionId: "typed-locally" });
        }

        expect((await mintRequest(device, { sessionId: "typed-locally" })).status).toBe(429);
    });

    it("answers 502 when the gateway cannot store the token, with no token", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "http-s");

        fakes.issueStatus = 500;

        const answer = await mintRequest(device);

        expect(answer).toMatchObject({ json: { error: "gateway_unavailable" }, status: 502 });
        expect(JSON.stringify(answer.json)).not.toContain("gk_");
    });
});

describe("POST /hosts/gateway-token/revoke", () => {
    it("revokes the tokens of the session the signing device holds, and no other computer's", async () => {
        const mine = await pair(state.owner);
        const sibling = await pair(state.owner);

        await seedSession(mine, "same-name");
        await seedSession(sibling, "same-name");
        await mintRequest(mine, { sessionId: "same-name" });
        await mintRequest(sibling, { sessionId: "same-name" });

        const answer = await send(hostGatewayRevokeHttpAction, "/hosts/gateway-token/revoke", mine, { check: "gateway_revoke", sessionId: "same-name" });

        expect(answer).toMatchObject({ json: { revoked: 1 }, status: 200 });

        const rows = await ledger();

        expect(rows.find((row) => row.deviceId === mine.deviceId)?.state).toBe("revoked");
        expect(rows.find((row) => row.deviceId === sibling.deviceId)?.state).toBe("active");
    });

    it("refuses a payload that is not a revoke or names no session", async () => {
        const device = await pair(state.owner);

        expect((await send(hostGatewayRevokeHttpAction, "/hosts/gateway-token/revoke", device, { check: "gateway_mint", sessionId: "s" })).status).toBe(400);
        expect((await send(hostGatewayRevokeHttpAction, "/hosts/gateway-token/revoke", device, { check: "gateway_revoke" })).status).toBe(400);
    });
});
