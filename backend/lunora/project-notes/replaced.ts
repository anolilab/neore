/**
 * The guarded write that ends a replaced row, as a replacement (`notes.ts`) and the sweep (`sweep.ts`) apply it. Apart from
 * both, and importing nothing: the sweep's module is loaded by `auth.ts`, which the note writes' imports lead back to.
 */
export const replacedPatch = (now: number, actorId: string, old: { updatedAt: number }) => {
    return {
        patch: {
            retiredAt: now,
            retiredById: actorId,
            retiredReason: "superseded" as const,
            status: "retired" as const,
            updatedAt: now,
            updatedById: actorId,
        },
        where: { status: "active" as const, updatedAt: old.updatedAt },
    };
};
