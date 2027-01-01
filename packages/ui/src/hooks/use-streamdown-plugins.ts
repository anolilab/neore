import { createCjkPlugin } from "@streamdown/cjk";
import { useEffect, useState } from "react";
import type { PluginConfig } from "streamdown";
import { defaultRehypePlugins } from "streamdown";
import type { PluggableList } from "unified";

import { code } from "../utils/code-highlighter";

/** One tilde is text: `5~10 minutes, or 15~20` holds two ranges, nothing to strike out. Streamdown gives its GFM plugin the same setting. */
const cjk = createCjkPlugin({ singleTilde: false });

/**
 * Streamdown plugins, with the heavy two loaded on demand.
 *
 * `@streamdown/math` pulls in KaTeX and `@streamdown/mermaid` pulls in Mermaid —
 * together most of a megabyte of JS. Every markdown renderer used to import
 * them statically, which put both on the startup path of every chat page (and
 * made the one lazy loader in `@neore/chat-ui` ineffective, since a module
 * imported statically anywhere cannot be split out). They are now only ever
 * reached through `import()` below, the first time a message actually contains
 * math or a mermaid block. Keep it that way: a single static import of either
 * package anywhere in the app brings them back to startup.
 */
export const BASIC_STREAMDOWN_PLUGINS: PluginConfig = { cjk, code };

// Matches what `singleDollarTextMath` parses as math; a lone `$20` has no pair.
const DOLLAR_PAIR_RE = /\$[^$\n]*\$/u;

// A backtick fence of any length (three or more) opening a mermaid block on its own line, which may sit in a
// bullet, numbered (`1.` or `1)`) list item, or quote. `toMermaidFence` lengthens the fence past any backtick run in the source.
const MERMAID_FENCE_RE = /^(?:\d+[.)]|[ \t>*+-])*`{3,}mermaid/mu;

export const needsHeavyStreamdownPlugins = (text: string): boolean =>
    MERMAID_FENCE_RE.test(text) || text.includes("$$") || DOLLAR_PAIR_RE.test(text) || text.includes(String.raw`\(`) || text.includes(String.raw`\[`);

// Held on an object so the loader mutates a property rather than rebinding a
// module-level `let` from inside a function.
const heavy: { cached: PluginConfig | null; loading: Promise<PluginConfig> | null } = { cached: null, loading: null };

export const loadHeavyStreamdownPlugins = (): Promise<PluginConfig> => {
    if (heavy.cached) {
        return Promise.resolve(heavy.cached);
    }

    // The mhchem contrib registers `\ce` and `\pu` on the shared KaTeX instance as
    // a side effect of import, so it has to load before any formula renders.
    heavy.loading ??= Promise.all([import("@streamdown/mermaid"), import("@streamdown/math"), import("katex/contrib/mhchem")])
        .then(([mermaidModule, mathModule]) => {
            const math = mathModule.createMathPlugin({ singleDollarTextMath: true });

            heavy.cached = { ...BASIC_STREAMDOWN_PLUGINS, math, mermaid: mermaidModule.mermaid };

            return heavy.cached;
        })
        .catch((error: unknown) => {
            // Let a later message retry a failed chunk load.
            heavy.loading = null;
            throw error;
        });

    return heavy.loading;
};

/** Streamdown's default rehype set: raw HTML parsed into the tree, then sanitized and hardened. */
const REHYPE_WITH_RAW_HTML: PluggableList = [defaultRehypePlugins.raw, defaultRehypePlugins.sanitize, defaultRehypePlugins.harden] as PluggableList;

/** The same without the raw-HTML step. Streamdown then shows any HTML node as text; sanitize and harden still run. */
const REHYPE_WITHOUT_RAW_HTML: PluggableList = [defaultRehypePlugins.sanitize, defaultRehypePlugins.harden] as PluggableList;

interface TreeNode {
    children?: TreeNode[];
    properties?: Record<string, unknown>;
    tagName?: string;
}

/** A link such as `a.ts:42`, whose name before the colon reads as an address scheme. */
const NAME_WITH_LINE = /^[\w-][\w.-]*\.[a-z][a-z\d]*:\d/iu;

const markFileLinks = (node: TreeNode): void => {
    const href = node.properties?.["href"];

    if (node.tagName === "a" && typeof href === "string" && NAME_WITH_LINE.test(href)) {
        node.properties = { ...node.properties, href: `./${href}` };
    }

    const { children = [] } = node;

    for (const child of children) {
        markFileLinks(child);
    }
};

/** Runs before the sanitizer, which would drop such a link's address as one with an unknown scheme. */
const rehypeFileLinks = () => markFileLinks;

const HOST_WITH_RAW_HTML: PluggableList = [
    defaultRehypePlugins.raw,
    rehypeFileLinks,
    defaultRehypePlugins.sanitize,
    defaultRehypePlugins.harden,
] as PluggableList;
const HOST_WITHOUT_RAW_HTML: PluggableList = [rehypeFileLinks, defaultRehypePlugins.sanitize, defaultRehypePlugins.harden] as PluggableList;

/**
 * Anything markdown could read as an HTML tag, comment, declaration or processing instruction. Without it the text
 * has no HTML node to parse; an autolink (`<https://…>`) or a `<` in code also matches, which only costs the skip.
 */
const HTML_TAG_RE = /<[a-z!/?]/iu;

/**
 * The rehype plugins for `text`. The raw-HTML step runs the whole block through an HTML parser, so it only runs when
 * the text has something that looks like a tag. Both lists are module constants: Streamdown re-parses every block
 * when the list's identity changes.
 */
export const streamdownRehypePlugins = (text: string): PluggableList => (HTML_TAG_RE.test(text) ? REHYPE_WITH_RAW_HTML : REHYPE_WITHOUT_RAW_HTML);

/** The rehype plugins for a coding agent's reply, which links files by name and line; else as {@link streamdownRehypePlugins}. */
export const hostRehypePlugins = (text: string): PluggableList => (HTML_TAG_RE.test(text) ? HOST_WITH_RAW_HTML : HOST_WITHOUT_RAW_HTML);

/**
 * The plugins to render `text` with: the basic set until the text needs math
 * or mermaid, then the full set once it has loaded (and from then on for every
 * renderer, since the modules are cached).
 */
const useStreamdownPlugins = (text: unknown): PluginConfig => {
    const [plugins, setPlugins] = useState<PluginConfig>(() => heavy.cached ?? BASIC_STREAMDOWN_PLUGINS);
    const needsHeavy = typeof text === "string" && needsHeavyStreamdownPlugins(text);

    useEffect(() => {
        if (!needsHeavy || plugins !== BASIC_STREAMDOWN_PLUGINS) {
            return undefined;
        }

        let cancelled = false;

        loadHeavyStreamdownPlugins()
            .then((loaded) => {
                if (!cancelled) {
                    setPlugins(loaded);
                }

                return undefined;
            })
            // A failed chunk load leaves the basic plugins in place: the text still
            // renders, only without math/diagram rendering.
            .catch(() => undefined);

        return () => {
            cancelled = true;
        };
    }, [needsHeavy, plugins]);

    return plugins;
};

export default useStreamdownPlugins;
