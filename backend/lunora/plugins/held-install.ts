/**
 * The lease checks every plugin step shares. A step holds the install only while the generation it started under is still the
 * current one AND, for a status that carries a lease (`installing`, `updating`), the lease has not run out: an action whose lease
 * expired may already have been taken over by repair or a new run, so it must write nothing more (`STALE_LEASE`).
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { shardWriteAllowed } from "./logic";

export const STALE = "STALE_LEASE: this install was taken over by another action";

const LEASED = new Set(["installing", "updating"]);

/** Statuses whose action works under a lease, an uninstall included (it has no `heldInstall` step of its own). */
const WORKING = new Set(["installing", "uninstalling", "updating"]);

/** Whether the lease an action started under has run out: the clock, not `ctx.now` (see {@link heldInstall}). */
export const leaseLapsed = (install: { leaseUntil?: number; status: string }): boolean =>
    WORKING.has(install.status) && install.leaseUntil !== undefined && install.leaseUntil <= Date.now();

/** The install row, after checking that the caller still holds the lease it started under. */
export const heldInstall = async (ctx: Pick<MutationCtx, "db">, installId: Id<"pluginInstalls">, generation: number) => {
    const install = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { _id: installId } });

    if (!install || install.generation !== generation) {
        throw new LunoraError("CONFLICT", STALE);
    }

    // The clock, not `ctx.now`: in a mutation composed from an action, `ctx.now` is the action's start, so a lease that ran out
    // while the action worked would still look held.
    if (LEASED.has(install.status) && install.leaseUntil !== undefined && install.leaseUntil <= Date.now()) {
        throw new LunoraError("CONFLICT", STALE);
    }

    return install;
};

/** The same check for a write to a sharded table (triggers, threads): the lease must also have time left to finish the write. */
export const heldInstallForShardWrite = async (ctx: Pick<MutationCtx, "db">, installId: Id<"pluginInstalls">, generation: number) => {
    const install = await heldInstall(ctx, installId, generation);

    if (
        LEASED.has(install.status) &&
        install.leaseUntil !== undefined &&
        !shardWriteAllowed({ generation }, { generation: install.generation, leaseUntil: install.leaseUntil }, Date.now())
    ) {
        throw new LunoraError("CONFLICT", STALE);
    }

    return install;
};

/**
 * Writes the install row only while its stored generation is still the one the caller holds. The read in {@link heldInstall} and a
 * later plain patch are separate statements on a `.global()` table, so a takeover can land between them; this write is conditional, and
 * a miss is `STALE_LEASE`. Writes to `pluginItems` cannot be fenced against the install row this way, so a step that writes both
 * writes the install row first.
 */
export const patchInstallIf = async (
    ctx: Pick<MutationCtx, "db">,
    installId: Id<"pluginInstalls">,
    generation: number,
    patch: Record<string, unknown>,
    stale: string = STALE,
    status?: string,
): Promise<void> => {
    // `status`, when given, is part of the condition too: a row that moved to another status since the read is not written.
    const { applied } = await ctx.db.patchIf("pluginInstalls", installId, {
        patch: patch as never,
        where: { generation, ...(status !== undefined && { status }) } as never,
    });

    if (!applied) {
        throw new LunoraError("CONFLICT", stale);
    }
};
