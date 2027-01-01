import { useLingui } from "@lingui/react/macro";
import { useMemo } from "react";

/** Mirrors `backend/lunora/memory/taxonomy.ts`. */
export const MEMORY_TYPES = ["identity", "preference", "context", "activity", "experience"] as const;

export type MemoryType = (typeof MEMORY_TYPES)[number];

export const isMemoryType = (value: unknown): value is MemoryType => typeof value === "string" && (MEMORY_TYPES as ReadonlyArray<string>).includes(value);

/** Translated label per memory type. */
export const useMemoryTypeLabels = (): Record<MemoryType, string> => {
    const { t } = useLingui();

    return useMemo(() => {
        return {
            activity: t`Activities`,
            context: t`Context`,
            experience: t`Experience`,
            identity: t`Identity`,
            preference: t`Preferences`,
        };
    }, [t]);
};
