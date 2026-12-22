import { defineDocs } from "fumadocs-mdx/macro";

/**
 * The published docs. The server loader and the browser content loader both
 * import this module, so it must stay free of server-only code.
 */
const docs = defineDocs({
    dir: "../../docs",
    docs: {
        // Only user-facing product documentation is published, and the extension
        // is what marks it: `.mdx` = product docs (all carry fumadocs
        // title/description frontmatter), `.md` = internal engineering notes
        // (`docs/analyze/`) which have no frontmatter and must not ship to the
        // public docs site. Internal engineering notes that are not product docs
        // live in the `AGENTS.md` files and `docs/agents/`.
        //
        // Negation patterns ("!analyze/**") do NOT work here: fumadocs-mdx's Vite
        // codegen maps every pattern through normalizeViteGlobPath, which prepends
        // "./" and turns "!analyze/**" into "./!analyze/**", silently disabling the
        // negation. Keep this an allow-list.
        files: ["**/*.mdx"],
        // Nothing reads the processed Markdown, and its compiled import of
        // `fumadocs-core/server` does not resolve from the repository's docs folder.
        postprocess: { includeProcessedMarkdown: false },
    },
});

export default docs;
