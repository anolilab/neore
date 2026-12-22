import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page";
import { use } from "react";

import docs from "@/lib/docs-collection";

const docsClient = docs.client();

/**
 * The docs routes' MDX loader. It lives in its own module so the routes can
 * reach it from their loaders through a dynamic import: referenced directly
 * from both the loader and the component, it became a shared route module,
 * which is not code-split, and put the docs page layout on every page's entry.
 */
export const preloadDocsContent = async (path: string): Promise<void> => {
    await docsClient.getPage(path)?.preload();
};

export const DocsContent = ({ description, path, title }: { description: string | undefined; path: string; title: string }) => {
    const page = docsClient.getPage(path);

    if (!page) {
        return null;
    }

    const { body: MDX, toc } = use(page.load());

    return (
        <DocsPage toc={toc}>
            <DocsTitle>{title}</DocsTitle>
            {description && <DocsDescription>{description}</DocsDescription>}
            <DocsBody>
                <MDX />
            </DocsBody>
        </DocsPage>
    );
};
