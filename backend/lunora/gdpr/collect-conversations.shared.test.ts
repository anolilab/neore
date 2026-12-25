/**
 * The export of a thread the owner shared: their own rows, which were stored masked, come out with their terms put back (it is their
 * data), a collaborator's masked row comes out with the label, and a summary kept masked is restored the same way.
 */
import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const { listRetentionForExport } = await import("../chat/archive-retention");
const { listGuestLinksForExport, listGuestNotesForExport } = await import("../chat/guest-links");
const { listPinsForExport } = await import("../chat/pins/functions");
const { listSnapshotsForExport } = await import("../chat/snapshots");
const { listMessagesByThreadIdAdmitted } = await import("../agent/messages");
const { listThreadSummariesForExport } = await import("../agent/thread-summaries");
const { listThreadsByUserIdInternal } = await import("../agent/threads");
const { getSensitiveTermsQuery } = await import("../chat/sensitive-terms-store");
const { createSensitiveTermMask } = await import("../chat/lib/sensitive-terms");
const { encryptKey } = await import("../lib/encryption");
const { default: schema } = await import("../schema");
const { collectConversations, collectThreadCollections, collectThreadTags } = await import("./steps");

const OWNER = "owner";
const COLLABORATOR = "collaborator";
const ENTRY = { id: "0a1b2c3d", term: "Anna Müller" };

describe("collectConversations: a shared thread's masked rows", () => {
    it("restores the owner's own rows and summary, and labels a collaborator's", async () => {
        registry.set("agent_messages:listMessagesByThreadIdAdmitted", listMessagesByThreadIdAdmitted);
        registry.set("agent_threads:listThreadsByUserIdInternal", listThreadsByUserIdInternal);
        registry.set("chat_archive_retention:listRetentionForExport", listRetentionForExport);
        registry.set("gdpr_steps:collectThreadTags", collectThreadTags);
        registry.set("gdpr_steps:collectThreadCollections", collectThreadCollections);
        registry.set("agent_thread_summaries:listThreadSummariesForExport", listThreadSummariesForExport);
        registry.set("chat_guest_links:listGuestNotesForExport", listGuestNotesForExport);
        registry.set("chat_guest_links:listGuestLinksForExport", listGuestLinksForExport);
        registry.set("chat_pins_functions:listPinsForExport", listPinsForExport);
        registry.set("chat_snapshots:listSnapshotsForExport", listSnapshotsForExport);
        registry.set("chat_sensitive_terms_store:getSensitiveTermsQuery", getSensitiveTermsQuery);

        const masked = createSensitiveTermMask([ENTRY]).mask("Write to Anna Müller");
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", { status: "active", title: "Shared", userId: OWNER });

                await context.db.insert("threadAccess", {
                    grantedAt: 0,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "write",
                    threadId,
                    userId: COLLABORATOR,
                });
                await context.db.insert("aiUserPreferences", {
                    sensitiveTermsEncrypted: await encryptKey(JSON.stringify([ENTRY]), "sensitive-terms"),
                    userId: OWNER,
                });

                const row = async (order: number, maskOwner: string) =>
                    await context.db.insert("messages", {
                        maskOwner,
                        message: { content: masked, role: "user" },
                        order,
                        status: "success",
                        stepOrder: 0,
                        text: masked,
                        threadId,
                        tool: false,
                        userId: maskOwner,
                    });

                await row(0, OWNER);

                await context.db.insert("threadContextSummaries", {
                    coveredCount: 50,
                    coveredUpToMessageId: await row(1, COLLABORATOR),
                    createdAt: 1_700_000_000_000,
                    summary: `The user writes to ${masked.slice("Write to ".length)}.`,
                    taintedBy: ["web"],
                    threadId,
                    userId: OWNER,
                });
            });

            const [conversation] = (await harness.action(async (context: any) => await context.runAction(collectConversations, { userId: OWNER }))) as {
                contextSummaries?: { summary: string }[];
                messages: { message?: unknown; text?: string }[];
            }[];
            const [own, theirs] = conversation!.messages;

            expect(own!.text).toBe("Write to Anna Müller");
            expect(theirs!.text).not.toContain("Anna");
            expect(theirs!.text).not.toContain(ENTRY.id);
            expect(conversation!.contextSummaries![0]!.summary).toBe("The user writes to Anna Müller.");
        } finally {
            harness.close();
        }
    });
});
