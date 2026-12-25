import { useLingui } from "@lingui/react/macro";
import { createFileRoute, notFound, rootRouteId } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useFumadocsLoader } from "fumadocs-core/source/client";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { Suspense } from "react";

import { DocsContent } from "@/lib/docs-client-loader";
import { docsHead } from "@/lib/docs-seo";
// Static import — TanStack Start's Vite plugin tree-shakes this from the client bundle
// because it's only referenced inside a createServerFn handler.
import docsSource from "@/lib/source";

// index.mdx is the root page of the docs section — its fumadocs slug is [] (empty array).
const serverIndexLoader = createServerFn({ method: "GET" }).handler(async () => {
    const page = docsSource.getPage([]);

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

const DocsIndexComponent = () => {
    const { t } = useLingui();
    const { description, path, pageTree, title } = useFumadocsLoader(Route.useLoaderData());

    return (
        <DocsLayout nav={{ title: t`Documentation` }} tree={pageTree}>
            <Suspense>
                <DocsContent description={description} path={path} title={title} />
            </Suspense>
        </DocsLayout>
    );
};

export const Route = createFileRoute("/docs/")({
    loader: async () => {
        const data = await serverIndexLoader();

        // Dynamic, so the loader (which is not code-split) does not pull fumadocs onto every route.
        const { preloadDocsContent } = await import("@/lib/docs-client-loader");

        await preloadDocsContent(data.path);

        return data;
    },
    component: DocsIndexComponent,
    head: ({ loaderData }) => docsHead(loaderData, "/docs"),
});
