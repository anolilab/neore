/**
 * The person's own browser as a device (`own-browser.ts`, `lib/extension.ts`): only behind its flag, and never more than the three browser tools. What the
 * extension itself refuses is tested in `apps/browser-extension/src/agent-browser/`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { signedIn } from "../../test/signed-in";

const state = vi.hoisted(() => {
    return { asked: [] as string[], impersonatedBy: undefined as string | undefined, isOn: false, registry: new Map<string, unknown>() };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const session = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId
            ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.impersonatedBy, isAdmin: false, userId: context.auth.userId }
            : null;

    return { ...(await importOriginal<object>()), getSessionUser: session, getSessionUserForQuery: session, getSessionUserForQueryLite: session };
});
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal<object>(), state.registry));
vi.mock("../lib/feature-flag", () => {
    return {
        isFeatureFlagEnabled: async (flag: string) => {
            state.asked.push(flag);

            return state.isOn;
        },
    };
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { default: schema } = await import("../schema");
const functions = await import("./functions");
const internals = await import("./internal");
const ownBrowser = await import("./own-browser");
const { signDevicePayload } = await import("./lib/signing");
const { resolveProjectLocation } = await import("../projects/machine-location");

registerModule(state.registry, "devices_own_browser", ownBrowser);
registerModule(state.registry, "devices_internal", internals);

let harness: ReturnType<typeof lunoraTest>;
let owner: string;

const as = (userId: string) => signedIn(harness, userId);
const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work as never)) as T;

const insertUser = async (fields: object = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("user", {
                createdAt: 0,
                email: `u${String(Math.random())}@example.com`,
                emailVerified: true,
                name: "U",
                updatedAt: 0,
                ...fields,
            }),
    );

const pair = async (userId = owner) =>
    (await as(userId).action(ownBrowser.pairOwnBrowser as never, { name: "Chrome on macOS", platform: "macos" } as never)) as {
        deviceId: string;
        secret: string;
    };

const tool = (name: string, kind = "browser") => {
    return { description: name, inputSchema: { type: "object" }, kind, name, readOnly: false };
};

const list = async ({ deviceId, secret }: { deviceId: string; secret: string }, tools: object[], fields: object = {}) => {
    const payload = JSON.stringify({ deviceId, issuedAt: Date.now(), kind: "manifest", tools, v: 1, ...fields });

    await as(owner).mutation(
        functions.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    Object.assign(state, { asked: [], impersonatedBy: undefined, isOn: true });
    owner = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("pairing the person's own browser", () => {
    it("is not to be had while the flag is off, nor by a guest or an admin acting as the person", async () => {
        state.isOn = false;
        await expect(as(owner).action(ownBrowser.getOwnBrowserAccess as never, {} as never)).resolves.toEqual({ available: false });
        await expect(pair()).rejects.toThrow("not available to you yet");
        expect(new Set(state.asked)).toEqual(new Set(["agent-own-browser"]));

        state.isOn = true;
        await expect(pair(await insertUser({ isAnonymous: true }))).rejects.toThrow("requires an account");

        state.impersonatedBy = "admin";
        await expect(as(owner).action(ownBrowser.getOwnBrowserAccess as never, {} as never)).resolves.toEqual({ available: false });
        await expect(pair()).rejects.toThrow("while impersonating");
        await expect(run(async (ctx) => await ctx.db.devices.findFirst({}))).resolves.toBeNull();
    });

    it("makes a device of its own kind that can hold the three browser tools and nothing else, whatever it signs", async () => {
        const browser = await pair();

        await list(
            browser,
            [tool("browser_open"), tool("browser_read"), tool("browser_act"), tool("shell_run", "shell"), tool("browser_open_all"), tool("fs_read", "browser")],
            {
                acpContext: true,
                acpOffers: [{ agentKey: "a", agentLabel: "A", folderId: "f", folderLabel: "F" }],
                acpSignIn: true,
                filesFolders: ["f"],
                protocol: 12,
            },
        );

        const [device] = (await as(owner).query(functions.listDevices as never, {} as never)) as Record<string, unknown>[];

        expect(device).toMatchObject({ toolNames: ["browser_open", "browser_read", "browser_act"], transport: "extension" });

        const stored = await run(async (ctx) => await ctx.db.get("devices", browser.deviceId));

        expect(stored.acpOffers).toEqual([]);

        for (const field of ["acpRemoteSignIn", "contextPush", "filesFolders", "hostProtocol"]) {
            expect(stored[field], field).toBeUndefined();
        }
    });
});

describe("a browser as a project's machine", () => {
    it("is refused: it has no folders", async () => {
        const { deviceId } = await pair();

        await expect(run(async (ctx) => await resolveProjectLocation(ctx, owner, deviceId as never, "/work"))).rejects.toThrow("Machine not found");
    });
});

describe("a call to the person's own browser", () => {
    it("asks there, as after outside text, unless the run is known to be the person's own", async () => {
        const browser = await pair();

        await list(browser, [tool("browser_open")]);

        const threadId = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Mail", userId: owner }));
        const taintOf = async (impersonated: boolean | undefined) => {
            const { callId } = await run(
                async (ctx) =>
                    await ctx.runMutation(internals.createDeviceCall, {
                        ...(impersonated !== undefined && { impersonated }),
                        deviceId: browser.deviceId,
                        input: '{"url":"https://mail.example/"}',
                        taintedBy: [],
                        threadId,
                        toolName: "browser_open",
                        userId: owner,
                    }),
            );
            const { envelope } = await run(async (ctx) => await ctx.db.get("deviceCalls", callId));

            return (JSON.parse(envelope) as { taintedBy: string[] }).taintedBy;
        };

        await expect(taintOf(false)).resolves.toEqual([]);
        await expect(taintOf(true)).resolves.toEqual(["web"]);
        await expect(taintOf(undefined)).resolves.toEqual(["web"]);
    });
});
