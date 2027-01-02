import type { I18n } from "@lingui/core";
import { lazyRouteComponent } from "@tanstack/react-router";

import type { LegalPath } from "@/features/marketing/legal/legal-documents";
import type { HeadPath } from "@/features/marketing/legal/legal-head";

const load = async (path: HeadPath, i18n: I18n) => {
    const { headOf } = await import("@/features/marketing/legal/legal-head");

    return headOf(path, i18n);
};

type Head = Awaited<ReturnType<typeof load>>;

/**
 * The `head` and `loader` of a legal page or of a form to end a contract. Both are in the first load of every page, which has no room
 * for the words of these eight: they come from a module of their own, through this one import.
 */
export const lazyHead = (path: HeadPath) => {
    return {
        head: ({ loaderData }: { loaderData?: Head }) => loaderData ?? {},
        loader: async ({ context }: { context: { i18n: I18n } }): Promise<Head> => await load(path, context.i18n),
    };
};

const loadPages = async () => await import("@/features/marketing/legal/legal-routes");

/** The options of a legal page's route: `name` is its export in `legal-routes.tsx`. */
export const legalRoute = (path: LegalPath, name: keyof Awaited<ReturnType<typeof loadPages>>) => {
    return { component: lazyRouteComponent(loadPages, name), ...lazyHead(path) };
};
