import { useLingui } from "@lingui/react/macro";
import { createFileRoute, notFound, rootRouteId } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useFumadocsLoader } from "fumadocs-core/source/client";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import type { CSSProperties } from "react";
import { Suspense } from "react";
import { array, string } from "zod";

import { DocsContent } from "@/lib/docs-client-loader";
import { docsHead } from "@/lib/docs-seo";
// Static import — TanStack Start's Vite plugin tree-shakes this from the client bundle
// because it's only referenced inside a createServerFn handler.
import docsSource from "@/lib/source";

const serverLoader = createServerFn({ method: "GET" })
    // Each segment is bounded too: an unbounded one reaches the page lookup as-is.
    .validator(array(string().max(256)).max(32))
    .handler(async ({ data: slugs }) => {
        const page = docsSource.getPage(slugs);

        if (!page) {
            // Not in the documentation's own layout: see `notFoundMode` in `router.tsx`.
            throw notFound({ routeId: rootRouteId });
        }

        return {
            description: page.data.description,
            path: page.path,
            pageTree: await docsSource.serializePageTree(docsSource.getPageTree()),
            title: page.data.title ?? "",
        };
    });

const DocumentPageComponent = () => {
    const { t } = useLingui();
    const { description, path, pageTree, title } = useFumadocsLoader(Route.useLoaderData());

    return (
        <DocsLayout
            containerProps={{
                // Offset the sticky marketing navbar (h-16 = 4rem)
                // so the fumadocs layout doesn't overflow and block page-level scrolling.
                style: { "--fd-docs-height": "calc(100dvh - 4rem)" } as CSSProperties,
            }}
            nav={{ title: t`Documentation` }}
            themeSwitch={{ enabled: false }}
            tree={pageTree}
        >
            <Suspense>
                <DocsContent description={description} path={path} title={title} />
            </Suspense>
        </DocsLayout>
    );
};

export const Route = createFileRoute("/docs/$")({
    loader: async ({ params }) => {
        const slugs = params._splat?.split("/").filter(Boolean) ?? [];
        const data = await serverLoader({ data: slugs });

        // Dynamic, so the loader (which is not code-split) does not pull fumadocs onto every route.
        const { preloadDocsContent } = await import("@/lib/docs-client-loader");

        await preloadDocsContent(data.path);

        return data;
    },
    component: DocumentPageComponent,
    head: ({ loaderData, match }) => docsHead(loaderData, match.pathname),
});
