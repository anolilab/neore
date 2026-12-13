/**
 * The owner's approved callback hosts, through the real session check: approving, listing, and removing a host, the refusal of a
 * name that is not a host, and the idempotent add and remove.
 */
/* eslint-disable sonarjs/no-hardcoded-ip -- test data: an address the host rule must refuse, never dialled */
import { lunoraTest } from "@lunora/testing";
import { describe, expect, it } from "vitest";

import { BATCH } from "../gdpr/batch";
import { beginAccountMove, MERGE_MARKER_MAX_AGE_MS } from "../lib/account-moves";
import { cascadeDeleteUser } from "./hooks";
import schema from "../schema";
import { MAX_APPROVED_HOSTS, MAX_LISTED_APPROVED_HOSTS } from "../public-api/events-webhook";
import { addEventWebhookHost, listEventWebhookHosts, removeEventWebhookHost } from "./event-webhook-hosts";

const signedIn = async (harness: ReturnType<typeof lunoraTest>) =>
    (await harness.run(async (context: any) => {
        const user = await context.db.insert("user", {
            createdAt: 0,
            email: "hosts@example.com",
            emailVerified: true,
            name: "Hosts",
            updatedAt: 0,
        });

        await context.db.insert("session", {
            createdAt: 0,
            expiresAt: Date.now() + 86_400_000,
            token: "hosts-session-token",
            updatedAt: 0,
            userId: user,
        });

        return { sessionId: "hosts-session", userId: user };
    })) as { sessionId: string; userId: string };

describe("the owner's approved callback hosts", () => {
    it("erases the owner's approved hosts with the account's cascade delete, as the admin cleanup runs it", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);
            await harness.run(async (context: any) => await context.runMutation(cascadeDeleteUser, { userId: identity.userId }));

            const left = await harness.run(async (context: any) => await context.db.eventWebhookHosts.findMany({ where: { userId: identity.userId } }));

            expect(left.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("erases more host and revocation rows than one batch holds, so none is left behind", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);

            await harness.run(async (context: any) => {
                for (let index = 0; index < BATCH + 20; index += 1) {
                    await context.db.insert("eventWebhookHosts", { createdAt: 0, host: `h${String(index)}.example.com`, userId: identity.userId });
                    await context.db.insert("eventWebhookRevocations", { createdAt: 0, host: `r${String(index)}.example.com`, userId: identity.userId });
                }
            });
            await harness.run(async (context: any) => await context.runMutation(cascadeDeleteUser, { userId: identity.userId }));

            const rows = await harness.run(async (context: any) => {
                return {
                    hosts: await context.db.eventWebhookHosts.findMany({ where: { userId: identity.userId } }),
                    revocations: await context.db.eventWebhookRevocations.findMany({ where: { userId: identity.userId } }),
                };
            });

            expect(rows.hosts.page).toStrictEqual([]);
            expect(rows.revocations.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("a removal of a host that was never approved writes no revocation", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            expect(await as.mutation(removeEventWebhookHost as never, { host: "never.example.com", userId: identity.userId } as never)).toStrictEqual({
                removed: false,
            });

            const revoked = await harness.run(
                async (context: any) => await context.db.eventWebhookRevocations.findMany({ where: { userId: identity.userId } }),
            );

            expect(revoked.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("refuses a host approved once the account's erasure has begun, and stores nothing", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => await beginAccountMove(context, identity.userId, "erasing", Date.now()));

            await expect(as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).rejects.toMatchObject({
                code: "FORBIDDEN",
                data: { code: "ACCOUNT_DELETING" },
            });

            const left = await harness.run(async (context: any) => await context.db.eventWebhookHosts.findMany({ where: { userId: identity.userId } }));

            expect(left.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("erases the owner's Events subscriptions, with their callback secrets, in the cascade delete", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);

            await harness.run(async (context: any) => {
                await context.db.insert("eventWebhookSubscriptions", {
                    argumentsKey: "{}",
                    createdAt: 0,
                    expiresAt: Date.now() + 86_400_000,
                    id: "sub_1",
                    keyHash: "hash-1",
                    minTimestamp: 0,
                    name: "run.completed",
                    principal: "key-1",
                    scanSeq: 0,
                    secretCiphertext: "ciphertext",
                    subscriptionLifetime: "life-1",
                    updatedAt: 0,
                    url: "https://hooks.example.com/neore",
                    userId: identity.userId,
                });
            });
            await harness.run(async (context: any) => await context.runMutation(cascadeDeleteUser, { userId: identity.userId }));

            const left = await harness.run(async (context: any) => await context.db.eventWebhookSubscriptions.findMany({ where: { userId: identity.userId } }));

            expect(left.page).toStrictEqual([]);

            // The shard is armed, so the sweep drains the subscription's queued deliveries.
            const census = await harness.run(async (context: any) => await context.db.shardActivity.findFirst({ where: { shardKey: identity.userId } }));

            expect(census?.nextDueAt).toBeDefined();
        } finally {
            harness.close();
        }
    });

    it("erases every host of the owner, past one page of rows, in the account's cascade delete", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);

            await harness.run(async (context: any) => {
                for (let index = 0; index < 60; index += 1) {
                    await context.db.insert("eventWebhookHosts", { createdAt: 0, host: `host-${index}.example.com`, userId: identity.userId });
                }
            });
            await harness.run(async (context: any) => await context.runMutation(cascadeDeleteUser, { userId: identity.userId }));

            const left = await harness.run(async (context: any) => await context.db.eventWebhookHosts.findMany({ where: { userId: identity.userId } }));

            expect(left.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("refuses a removal while the account is merging, so the merge cannot undo it", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);
            await harness.run(async (context: any) => await beginAccountMove(context, identity.userId, "merging", Date.now()));

            await expect(as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).rejects.toMatchObject({
                code: "FORBIDDEN",
                data: { code: "ACCOUNT_MERGING" },
            });
        } finally {
            harness.close();
        }
    });

    it("refuses an approval while the account is merging, and says why in a code the card can translate", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => await beginAccountMove(context, identity.userId, "merging", Date.now()));

            await expect(as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).rejects.toMatchObject({
                code: "FORBIDDEN",
                data: { code: "ACCOUNT_MERGING" },
            });
        } finally {
            harness.close();
        }
    });

    it("pages the owner's approvals past one page, so a host beyond the first page is listed and can be read to the end", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => {
                for (let index = 0; index <= MAX_LISTED_APPROVED_HOSTS; index += 1) {
                    await context.db.insert("eventWebhookHosts", { createdAt: index, host: `host-${index}.example.com`, userId: identity.userId });
                }
            });

            const first = (await as.query(listEventWebhookHosts as never, { userId: identity.userId } as never)) as {
                continueCursor: string | null;
                hosts: unknown[];
                isDone: boolean;
            };

            expect(first.hosts).toHaveLength(MAX_LISTED_APPROVED_HOSTS);
            expect(first.isDone).toBe(false);
            expect(first.continueCursor).toEqual(expect.any(String));

            const rest = (await as.query(listEventWebhookHosts as never, { cursor: first.continueCursor, userId: identity.userId } as never)) as {
                hosts: unknown[];
                isDone: boolean;
            };

            expect(rest.hosts).toHaveLength(1);
            expect(rest.isDone).toBe(true);
        } finally {
            harness.close();
        }
    });

    it("refuses the host past the approval limit with its own code, and approves nothing further", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => {
                for (let index = 0; index < MAX_APPROVED_HOSTS; index += 1) {
                    await context.db.insert("eventWebhookHosts", { createdAt: 0, host: `host-${index}.example.com`, userId: identity.userId });
                }
            });

            await expect(as.mutation(addEventWebhookHost as never, { host: "one-more.example.com", userId: identity.userId } as never)).rejects.toMatchObject({
                code: "INVALID_INPUT",
                data: { code: "HOST_LIMIT" },
            });
        } finally {
            harness.close();
        }
    });

    it("refuses a removal once the account's erasure has begun, so no revocation outlives the purge", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => await beginAccountMove(context, identity.userId, "erasing", Date.now()));

            await expect(as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).rejects.toMatchObject({
                code: "FORBIDDEN",
                data: { code: "ACCOUNT_DELETING" },
            });

            const left = await harness.run(async (context: any) => await context.db.eventWebhookRevocations.findMany({ where: { userId: identity.userId } }));

            expect(left.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("refuses a removal while a merge is importing into the account, so the copy cannot restore the host", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);
            await harness.run(async (context: any) => await beginAccountMove(context, identity.userId, "importing", Date.now()));

            await expect(as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).rejects.toMatchObject({
                code: "FORBIDDEN",
                data: { code: "ACCOUNT_MERGING" },
            });
        } finally {
            harness.close();
        }
    });

    it("does not let a stale importing marker, left by a merge given up on, block a removal", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);
            await harness.run(
                async (context: any) => await beginAccountMove(context, identity.userId, "importing", Date.now() - MERGE_MARKER_MAX_AGE_MS - 1000),
            );

            expect(await as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).toStrictEqual({
                removed: true,
            });
        } finally {
            harness.close();
        }
    });

    it("a removal leaves a revocation that the next approval clears, so a merge that resumes skips the host", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);
            await as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);

            const revoked = await harness.run(
                async (context: any) => await context.db.eventWebhookRevocations.findMany({ where: { userId: identity.userId } }),
            );

            expect(revoked.page.map((row: { host: string }) => row.host)).toStrictEqual(["hooks.example.com"]);

            await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);

            const cleared = await harness.run(
                async (context: any) => await context.db.eventWebhookRevocations.findMany({ where: { userId: identity.userId } }),
            );

            expect(cleared.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("removes every row of a host held in more rows than the add cap and one page reads, so none is left approved and the removal is recorded", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => {
                for (let index = 0; index <= MAX_LISTED_APPROVED_HOSTS; index += 1) {
                    await context.db.insert("eventWebhookHosts", { createdAt: 0, host: "hooks.example.com", userId: identity.userId });
                }
            });

            expect(await as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).toStrictEqual({
                removed: true,
            });

            const { left, revoked } = await harness.run(async (context: any) => {
                const hosts = await context.db.eventWebhookHosts.findMany({
                    consistency: "primary",
                    where: { host: "hooks.example.com", userId: identity.userId },
                });
                const revocations = await context.db.eventWebhookRevocations.findMany({ where: { userId: identity.userId } });

                return { left: hosts.page.length, revoked: revocations.page.map((row: { host: string }) => row.host) };
            });

            expect(left).toBe(0);
            expect(revoked).toStrictEqual(["hooks.example.com"]);
        } finally {
            harness.close();
        }
    });

    it("refuses a removal confirmed against an older approval of the host, and changes nothing", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);

            const { hosts } = (await as.query(listEventWebhookHosts as never, { userId: identity.userId } as never)) as { hosts: { createdAt: number }[] };

            expect(
                await as.mutation(
                    removeEventWebhookHost as never,
                    {
                        approvedAt: hosts[0]!.createdAt - 1,
                        host: "hooks.example.com",
                        userId: identity.userId,
                    } as never,
                ),
            ).toStrictEqual({ approvedAt: hosts[0]!.createdAt, removed: false });

            const { revoked, rows } = await harness.run(async (context: any) => {
                const approvals = await context.db.eventWebhookHosts.findMany({ consistency: "primary", where: { userId: identity.userId } });
                const revocations = await context.db.eventWebhookRevocations.findMany({ where: { userId: identity.userId } });

                return { revoked: revocations.page.length, rows: approvals.page.length };
            });

            expect(rows).toBe(1);
            expect(revoked).toBe(0);
        } finally {
            harness.close();
        }
    });

    it("refuses a removal when a newer approval of the host sits past the first page of rows", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => {
                for (let index = 0; index <= MAX_LISTED_APPROVED_HOSTS; index += 1) {
                    await context.db.insert("eventWebhookHosts", {
                        createdAt: index === MAX_LISTED_APPROVED_HOSTS ? 500 : 100,
                        host: "hooks.example.com",
                        userId: identity.userId,
                    });
                }
            });

            expect(
                await as.mutation(removeEventWebhookHost as never, { approvedAt: 100, host: "hooks.example.com", userId: identity.userId } as never),
            ).toStrictEqual({ approvedAt: 500, removed: false });
        } finally {
            harness.close();
        }
    });

    it("reports the newest approval of a host held on a page the owner has not loaded, so confirming with it removes the host", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => {
                for (let index = 0; index <= MAX_LISTED_APPROVED_HOSTS; index += 1) {
                    await context.db.insert("eventWebhookHosts", {
                        createdAt: index === MAX_LISTED_APPROVED_HOSTS ? 500 : 100,
                        host: "hooks.example.com",
                        userId: identity.userId,
                    });
                }
            });

            const refused = (await as.mutation(
                removeEventWebhookHost as never,
                { approvedAt: 100, host: "hooks.example.com", userId: identity.userId } as never,
            )) as { approvedAt?: number; removed: boolean };

            expect(refused).toStrictEqual({ approvedAt: 500, removed: false });
            expect(
                await as.mutation(
                    removeEventWebhookHost as never,
                    { approvedAt: refused.approvedAt, host: "hooks.example.com", userId: identity.userId } as never,
                ),
            ).toStrictEqual({ removed: true });
        } finally {
            harness.close();
        }
    });

    it("removes the host when the removal names the current approval", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);

            const { hosts } = (await as.query(listEventWebhookHosts as never, { userId: identity.userId } as never)) as { hosts: { createdAt: number }[] };

            expect(
                await as.mutation(
                    removeEventWebhookHost as never,
                    {
                        approvedAt: hosts[0]!.createdAt,
                        host: "hooks.example.com",
                        userId: identity.userId,
                    } as never,
                ),
            ).toStrictEqual({ removed: true });
            expect(await as.query(listEventWebhookHosts as never, { userId: identity.userId } as never)).toStrictEqual({
                continueCursor: null,
                hosts: [],
                isDone: true,
            });
        } finally {
            harness.close();
        }
    });

    it("lists the owner's approvals oldest first by their dates, whatever order they were stored in", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => {
                await context.db.insert("eventWebhookHosts", { createdAt: 300, host: "c.example.com", userId: identity.userId });
                await context.db.insert("eventWebhookHosts", { createdAt: 100, host: "a.example.com", userId: identity.userId });
                await context.db.insert("eventWebhookHosts", { createdAt: 200, host: "b.example.com", userId: identity.userId });
            });

            const listed = (await as.query(listEventWebhookHosts as never, { userId: identity.userId } as never)) as { hosts: { host: string }[] };

            expect(listed.hosts.map((row) => row.host)).toStrictEqual(["a.example.com", "b.example.com", "c.example.com"]);
        } finally {
            harness.close();
        }
    });

    it("counts distinct host names against the add cap, so duplicate rows from a merge do not refuse an eligible host", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => {
                for (let index = 0; index < 50; index += 1) {
                    await context.db.insert("eventWebhookHosts", { createdAt: 0, host: `host-${index % 25}.example.com`, userId: identity.userId });
                }
            });

            expect(await as.mutation(addEventWebhookHost as never, { host: "fresh.example.com", userId: identity.userId } as never)).toStrictEqual({
                host: "fresh.example.com",
            });
        } finally {
            harness.close();
        }
    });

    it("lists every host a merge left the owner with, past the add cap", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => {
                for (let index = 0; index < 60; index += 1) {
                    await context.db.insert("eventWebhookHosts", { createdAt: 0, host: `host-${index}.example.com`, userId: identity.userId });
                }
            });

            const listed = (await as.query(listEventWebhookHosts as never, { userId: identity.userId } as never)) as { hosts: unknown[] };

            expect(listed.hosts).toHaveLength(60);
        } finally {
            harness.close();
        }
    });

    it("removes a host held in two rows, as a merge can leave one, so it is no longer approved", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await harness.run(async (context: any) => {
                for (let index = 0; index < 2; index += 1) {
                    await context.db.insert("eventWebhookHosts", { createdAt: 0, host: "hooks.example.com", userId: identity.userId });
                }
            });

            expect(await as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).toStrictEqual({
                removed: true,
            });
            expect(await as.query(listEventWebhookHosts as never, { userId: identity.userId } as never)).toStrictEqual({
                continueCursor: null,
                hosts: [],
                isDone: true,
            });
        } finally {
            harness.close();
        }
    });

    it("ends the owner's subscriptions on a removed host, leaves others, and arms the shard to drain their deliveries", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);
            const subscription = (host: string, keyHash: string) => {
                return {
                    argumentsKey: "{}",
                    createdAt: 0,
                    expiresAt: Date.now() + 86_400_000,
                    id: `sub_${keyHash}`,
                    keyHash,
                    minTimestamp: 0,
                    name: "run.completed",
                    principal: "key-1",
                    scanSeq: 0,
                    secretCiphertext: "ciphertext",
                    subscriptionLifetime: `life-${keyHash}`,
                    updatedAt: 0,
                    url: `https://${host}/neore`,
                    userId: identity.userId,
                };
            };

            await harness.run(async (context: any) => {
                for (const host of ["hooks.example.com", "other.example.com"]) {
                    await context.db.insert("eventWebhookHosts", { createdAt: 0, host, userId: identity.userId });
                }

                await context.db.insert("eventWebhookSubscriptions", subscription("hooks.example.com", "a"));
                await context.db.insert("eventWebhookSubscriptions", subscription("other.example.com", "b"));
            });

            expect(await as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).toStrictEqual({
                removed: true,
            });

            const left = await harness.run(async (context: any) => await context.db.eventWebhookSubscriptions.findMany({ where: { userId: identity.userId } }));
            const census = await harness.run(async (context: any) => await context.db.shardActivity.findFirst({ where: { shardKey: identity.userId } }));

            expect(left.page.map((row: { keyHash: string }) => row.keyHash)).toStrictEqual(["b"]);
            expect(census?.nextDueAt).toBeDefined();
        } finally {
            harness.close();
        }
    });

    it("approves a host, lists it, approves it again without a second row, and removes it", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            expect(await as.mutation(addEventWebhookHost as never, { host: "Hooks.Example.com", userId: identity.userId } as never)).toStrictEqual({
                host: "hooks.example.com",
            });
            expect(await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).toStrictEqual({
                host: "hooks.example.com",
            });

            const listed = (await as.query(listEventWebhookHosts as never, { userId: identity.userId } as never)) as { hosts: { host: string }[] };

            expect(listed.hosts.map((row) => row.host)).toStrictEqual(["hooks.example.com"]);
            expect(await as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).toStrictEqual({
                removed: true,
            });
            expect(await as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never)).toStrictEqual({
                removed: false,
            });
            expect(await as.query(listEventWebhookHosts as never, { userId: identity.userId } as never)).toStrictEqual({
                continueCursor: null,
                hosts: [],
                isDone: true,
            });
        } finally {
            harness.close();
        }
    });

    it("refuses a value that is not a host name: an address, a single label, or a URL", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            // The card translates INVALID_HOST, so a refused name carries that code, not only an INVALID_INPUT.
            for (const host of ["10.0.0.1", "localhost", "https://hooks.example.com"]) {
                await expect(as.mutation(addEventWebhookHost as never, { host, userId: identity.userId } as never)).rejects.toMatchObject({
                    code: "INVALID_INPUT",
                    data: { code: "INVALID_HOST" },
                });
            }
        } finally {
            harness.close();
        }
    });

    it("refuses a call that names another account, for the list, an approval and a removal, and changes no row", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);
            const as = harness.withIdentity(identity as never);

            await as.mutation(addEventWebhookHost as never, { host: "hooks.example.com", userId: identity.userId } as never);

            await expect(as.query(listEventWebhookHosts as never, { userId: "someone-else" } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
            await expect(as.mutation(addEventWebhookHost as never, { host: "other.example.com", userId: "someone-else" } as never)).rejects.toMatchObject({
                code: "FORBIDDEN",
            });
            await expect(as.mutation(removeEventWebhookHost as never, { host: "hooks.example.com", userId: "someone-else" } as never)).rejects.toMatchObject({
                code: "FORBIDDEN",
            });

            const left = await harness.run(async (context: any) => await context.db.eventWebhookHosts.findMany({ where: { userId: identity.userId } }));
            const revoked = await harness.run(
                async (context: any) => await context.db.eventWebhookRevocations.findMany({ where: { userId: identity.userId } }),
            );

            expect(left.page.map((row: { host: string }) => row.host)).toStrictEqual(["hooks.example.com"]);
            expect(revoked.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("erases the account's webhook verification records with the cascade delete, past one batch", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const identity = await signedIn(harness);

            await harness.run(async (context: any) => {
                for (let index = 0; index < 205; index += 1) {
                    await context.db.insert("eventWebhookVerifications", {
                        createdAt: index,
                        principal: "key-1",
                        url: `https://hooks.example.com/${index}`,
                        userId: identity.userId,
                        verifiedUntil: 9,
                    });
                }
            });
            await harness.run(async (context: any) => await context.runMutation(cascadeDeleteUser, { userId: identity.userId }));

            const left = await harness.run(async (context: any) => await context.db.eventWebhookVerifications.findMany({ where: { userId: identity.userId } }));

            expect(left.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });
});
