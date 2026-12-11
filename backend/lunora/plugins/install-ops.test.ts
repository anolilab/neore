import { LunoraError } from "lunorash/server";
import { describe, expect, it, vi } from "vitest";

import { BundleImportError } from "../skills/bundle-plan";
import { childOps, importFailure } from "./install-ops";

vi.mock("../_generated/internal", () => {
    return {
        internal: {
            chat: { group: { functions: { createPluginGroupChat: "createGroup" } } },
            plugins: { install_steps: { recordCreated: "recordCreated" }, repair_resume: { childIdForMarker: "childFor" } },
            skills: { bundle: { removeImportedItem: "remove" }, create_skill: { createPluginSkill: "createSkill" } },
            triggers: { functions: { createPluginTrigger: "createTrigger" } },
        },
    };
});

const SKILL = { description: "d", instructions: "i", name: "n", slug: "n" } as never;

const RE_SHA256_HEX = /^[\da-f]{64}$/;

describe("child operations", () => {
    it("deletes nothing once its lease was taken over, so a newer repair keeps the children it adopted", async () => {
        const calls: string[] = [];
        const runMutation = vi.fn(async (ref: string) => {
            calls.push(ref);

            if (ref === "recordCreated" && calls.filter((call) => call === "recordCreated").length === 2) {
                throw new LunoraError("CONFLICT", "STALE_LEASE: this install was taken over by another action");
            }

            return ref === "createSkill" ? `skill-${String(calls.length)}` : null;
        });
        const ops = childOps({ runMutation } as never, {
            generation: 1,
            installId: "install",
            intentFor: async () => "intent",
            isPremium: true,
            userId: "owner",
            version: "1.0.0",
        });

        await ops.createSkill(SKILL, "skill:a");
        await expect(ops.createSkill(SKILL, "skill:b")).rejects.toThrow("STALE_LEASE");
        await ops.deleteSkill("skill-1");

        expect(calls).not.toContain("remove");
    });

    const opsWith = (runMutation: (ref: string) => Promise<unknown>) =>
        childOps({ runMutation } as never, {
            generation: 1,
            installId: "install",
            intentFor: async () => "intent",
            isPremium: true,
            userId: "owner",
            version: "1.0.0",
        });

    it("removes a child it created when linking it fails, so a clean rollback leaves no orphan", async () => {
        const calls: string[] = [];
        const ops = opsWith(async (ref) => {
            calls.push(ref);

            if (ref === "recordCreated") {
                throw new Error("database busy");
            }

            return ref === "createSkill" ? "skill-1" : { kept: false };
        });

        await expect(ops.createSkill(SKILL, "skill:a")).rejects.toThrow("database busy");
        expect(calls).toEqual(["createSkill", "recordCreated", "remove"]);
    });

    it("names the child in leftBehind when it cannot be removed after a failed link", async () => {
        const ops = opsWith(async (ref) => {
            if (ref === "recordCreated" || ref === "remove") {
                throw new Error("database busy");
            }

            return "skill-1";
        });

        await expect(ops.createSkill(SKILL, "skill:a")).rejects.toMatchObject({ leftBehind: ["skill:a"], name: "BundleImportError" });
    });

    it("removes a skill whose create threw after its row was written, found by its marker", async () => {
        const calls: string[] = [];
        const ops = opsWith(async (ref) => {
            calls.push(ref);

            if (ref === "createSkill") {
                throw new Error("bookkeeping failed");
            }

            return ref === "childFor" ? "half-made-skill" : { kept: false };
        });

        await expect(ops.createSkill(SKILL, "skill:a")).rejects.toThrow("bookkeeping failed");
        expect(calls).toEqual(["createSkill", "childFor", "remove"]);
    });

    it("names the child in leftBehind when the create failed and its marker lookup fails too", async () => {
        const ops = opsWith(async (ref) => {
            if (ref === "createSkill") {
                throw new Error("bookkeeping failed");
            }

            if (ref === "childFor") {
                throw new Error("database busy");
            }

            return null;
        });

        await expect(ops.createSkill(SKILL, "skill:a")).rejects.toMatchObject({ leftBehind: ["skill:a"], name: "BundleImportError" });
    });

    it("names a half-made child in leftBehind when it cannot be removed", async () => {
        const ops = opsWith(async (ref) => {
            if (ref === "createSkill") {
                throw new Error("bookkeeping failed");
            }

            if (ref === "remove") {
                throw new Error("database busy");
            }

            return ref === "childFor" ? "half-made-skill" : null;
        });

        await expect(ops.createSkill(SKILL, "skill:a")).rejects.toMatchObject({ leftBehind: ["skill:a"], name: "BundleImportError" });
    });

    it("keeps a child whose link failed because the lease was lost", async () => {
        const calls: string[] = [];
        const ops = opsWith(async (ref) => {
            calls.push(ref);

            if (ref === "recordCreated") {
                throw new LunoraError("CONFLICT", "STALE_LEASE: this install was taken over by another action");
            }

            return "skill-1";
        });

        await expect(ops.createSkill(SKILL, "skill:a")).rejects.toThrow("STALE_LEASE");
        expect(calls).not.toContain("remove");
    });

    it("stops deleting once the delete reports that another action holds the install, though no step reported a stale lease", async () => {
        const calls: string[] = [];
        const ops = opsWith(async (ref) => {
            calls.push(ref);

            return { kept: true, leaseLost: true };
        });

        await ops.deleteSkill("skill-1");
        await ops.deleteSkill("skill-2");

        expect(calls).toEqual(["remove"]);
    });

    it("deletes a skill it created with the content it planned, so a rollback keeps one the owner edited", async () => {
        const runMutation = vi.fn(async (ref: string) => (ref === "createSkill" ? "skill-1" : { kept: false }));
        const ops = opsWith(runMutation);

        await ops.createSkill(SKILL, "skill:a");
        await ops.deleteSkill("skill-1");

        const [, args] = runMutation.mock.calls.find(([ref]) => ref === "remove") as unknown as [string, { expectedHash?: string }];

        expect(args.expectedHash).toMatch(RE_SHA256_HEX);
    });

    it("deletes a skill it did not create with no hash", async () => {
        const runMutation = vi.fn(async (_ref: string, _args?: unknown) => {
            return { kept: false };
        });

        await opsWith(runMutation).deleteSkill("skill-9");

        expect(runMutation.mock.calls[0]?.[1]).toMatchObject({ expectedHash: undefined });
    });

    it("passes its lease to the delete, which checks it in the same mutation", async () => {
        const runMutation = vi.fn(async () => {
            return { kept: false };
        });
        const ops = childOps({ runMutation } as never, {
            generation: 1,
            installId: "install",
            intentFor: async () => "intent",
            isPremium: true,
            userId: "owner",
            version: "1.0.0",
        });

        await ops.deleteSkill("skill-1");

        expect(runMutation).toHaveBeenCalledWith("remove", { id: "skill-1", kind: "skill", lease: { generation: 1, installId: "install" }, userId: "owner" });
    });
});

describe("importFailure", () => {
    it("keeps the rate-limit code and its retry hint on a resumable failure", () => {
        const limit = new LunoraError("TOO_MANY_REQUESTS", "Rate limit exceeded.", { data: { retryAfterMs: 1500 } });
        const failure = importFailure(new BundleImportError("kept", [], true, limit)) as LunoraError;

        expect(failure.code).toBe("TOO_MANY_REQUESTS");
        expect(failure.data).toMatchObject({ retryAfterMs: 1500 });
    });

    it("reports any other import failure as a bad request", () => {
        expect((importFailure(new BundleImportError("could not import", [])) as LunoraError).code).toBe("BAD_REQUEST");
    });
});
