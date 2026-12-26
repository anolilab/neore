/* eslint-disable unicorn/no-await-expression-member -- reading one field of an awaited row keeps each assertion on one line */
/** Signing in while the account is being deleted would write data behind erasure steps that already ran. Drives a REAL better-auth instance. */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ACCOUNT_BEING_DELETED } from "./deletion-sign-in-guard";

const SITE = "http://localhost:3000";
const PASSWORD = "a-long-enough-password"; // secret-scanner:allow

describe("signing in while the account is being deleted", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.stubEnv("SITE_URL", SITE);
        vi.stubEnv("SIGNUP_INVITE_ONLY", "false");
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("is refused, asked on the account's own shard, and makes no session; it works again when the deletion failed", async () => {
        const { buildAuthConfig } = await import("../auth");
        const asked: string[] = [];
        let isUnderway = false;
        const namespace = {
            get: (id: string) => {
                return {
                    fetch: async (request: Request) => {
                        const isGuard = `${request.url} ${await request.clone().text()}`.includes("isDeletionUnderwayFor");

                        if (isGuard) {
                            asked.push(id);
                        }

                        return Response.json({ result: isGuard ? isUnderway : null });
                    },
                };
            },
            idFromName: (name: string) => name,
            jurisdiction: () => namespace,
        };
        const db: Record<string, Record<string, unknown>[]> = {};
        const auth = betterAuth({
            ...buildAuthConfig({ AUTH_SECRET: "s".repeat(48), DB: {} as never, SHARD: namespace as never }),
            baseURL: SITE,
            database: memoryAdapter(db),
        });

        const { tables } = await auth.$context;

        for (const table of Object.values(tables)) {
            db[table.modelName] ??= [];
        }

        const post = async (path: string, body: object) =>
            await auth.handler(
                new Request(`${SITE}/api/auth${path}`, {
                    body: JSON.stringify(body),
                    headers: { "content-type": "application/json", origin: SITE },
                    method: "POST",
                }),
            );
        const signIn = async () => await post("/sign-in/email", { email: "member@example.com", password: PASSWORD });
        const signedUp = (await (await post("/sign-up/email", { email: "member@example.com", name: "Member", password: PASSWORD })).json()) as {
            user: { id: string };
        };
        const sessions = db.session!.length;

        isUnderway = true;

        const refused = await signIn();

        expect(refused.status).toBe(403);
        await expect(refused.json()).resolves.toMatchObject({ code: ACCOUNT_BEING_DELETED });
        expect(db.session).toHaveLength(sessions);
        expect(new Set(asked)).toStrictEqual(new Set([signedUp.user.id]));

        isUnderway = false;

        expect((await signIn()).status).toBe(200);
    });
});
