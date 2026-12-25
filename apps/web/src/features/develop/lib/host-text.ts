/**
 * Turns the text of a Git host into what it means there, from the rules the backend sends as data (`HostTextRules`): `#12`, `!5`, a
 * commit id and `@name` become links to the host, and the address of an upload is made whole. It works on the parsed Markdown, before
 * the renderer cleans it, and makes links, line breaks and images alone: nothing here is ever HTML.
 */
import type { HostTextRules } from "@neore/backend/source-control/types";

/** The parts of a Markdown syntax tree this reads and makes. */
interface MarkdownNode {
    alt?: string | null;
    children?: MarkdownNode[];
    type: string;
    url?: string;
    value?: string;
}

/** Text inside these is no reference: it is a link already, or an address. */
const CLOSED = new Set(["definition", "image", "imageReference", "link", "linkReference"]);

/**
 * `#12`, `!12`, `@name` or 7 to 40 hex digits, each standing alone. What follows a word, a slash or another mark is part of something
 * else: `acme/app#12` is another repository's, `a@b.c` an address. Every part has a bound, so a hostile text costs one pass.
 */
const REFERENCE = /(?<![\w/&#!@.-])(?:(?<mark>[#!])(?<number>\d{1,10})|@(?<person>\w(?:[\w.-]{0,100}\w)?)|(?<commit>[\da-f]{7,40}))(?![\w/])/gu;

const DIGIT = /\d/u;
const HEX_LETTER = /[a-f]/u;

/** A number, or a word of the letters a to f, is no commit id. */
const isCommit = (text: string): boolean => DIGIT.test(text) && HEX_LETTER.test(text);

/** What stands for the number, name or commit id in an address of the rules. */
const PLACE = "{id}";

const at = (address: string, id: string): string => address.split(PLACE).join(encodeURIComponent(id));

const targetOf = (groups: Record<string, string | undefined>, { references }: HostTextRules): string | undefined => {
    const { commit, mark, number, person } = groups;

    if (number !== undefined) {
        const rule = references.numbers.find(({ prefix }) => prefix === mark);

        return rule && at(rule.url, number);
    }

    if (person !== undefined) {
        return references.person === null ? undefined : at(references.person, person);
    }

    return commit !== undefined && references.commit !== null && isCommit(commit) ? at(references.commit, commit) : undefined;
};

const textNode = (value: string): MarkdownNode[] => (value === "" ? [] : [{ type: "text", value }]);

/** One text as its plain parts and the references in it. */
const withReferences = (text: string, rules: HostTextRules): MarkdownNode[] => {
    const parts: MarkdownNode[] = [];
    let from = 0;

    for (const match of text.matchAll(REFERENCE)) {
        const url = targetOf(match.groups ?? {}, rules);

        if (url !== undefined) {
            parts.push(...textNode(text.slice(from, match.index)), { children: textNode(match[0]), type: "link", url });
            from = match.index + match[0].length;
        }
    }

    return [...parts, ...textNode(text.slice(from))];
};

const withLineBreaks = (nodes: MarkdownNode[]): MarkdownNode[] =>
    nodes.flatMap((node) => {
        if (node.type !== "text" || node.value === undefined) {
            return [node];
        }

        return node.value.split("\n").flatMap((line, index) => [...(index > 0 ? [{ type: "break" }] : []), ...textNode(line)]);
    });

const VIDEO_NAME = /\.(?:m4v|mov|mp4|ogv|webm)$/iu;
/** Marks an upload that its text shows as a video without saying so in its name. Only for the page: it is never sent. */
const VIDEO_MARK = "#video";

const absoluteUpload = (url: string, { uploads }: HostTextRules): string =>
    uploads.root !== null && url.startsWith("/uploads/") ? `${uploads.root}${url}` : url;

/** An upload of the host, from its address in a text: what to ask the backend for, and whether it is a video. `null` for any other image. */
export const uploadOf = (url: string, rules: HostTextRules): { isVideo: boolean; url: string } | null => {
    const isMarked = url.endsWith(VIDEO_MARK);
    const address = isMarked ? url.slice(0, -VIDEO_MARK.length) : url;

    if (!URL.canParse(address) || rules.uploads.prefixes.every((prefix) => !address.startsWith(prefix))) {
        return null;
    }

    return { isVideo: isMarked || VIDEO_NAME.test(new URL(address).pathname), url: address };
};

/** A paragraph of nothing but the address of an upload is how a host writes a video. */
const loneUpload = (node: MarkdownNode, rules: HostTextRules): MarkdownNode | undefined => {
    const [link, ...rest] = node.children ?? [];
    const isLone = node.type === "paragraph" && rest.length === 0 && link?.type === "link" && link.url !== undefined && link.children?.[0]?.value === link.url;

    return isLone && uploadOf(link.url ?? "", rules) !== null ? { alt: "", type: "image", url: `${link.url ?? ""}${VIDEO_MARK}` } : undefined;
};

const transformed = (node: MarkdownNode, rules: HostTextRules): MarkdownNode => {
    if (node.children === undefined || CLOSED.has(node.type)) {
        return node;
    }

    const lone = loneUpload(node, rules);

    if (lone !== undefined) {
        return { ...node, children: [lone] };
    }

    const children = node.children.flatMap((child): MarkdownNode[] => {
        if (child.type === "text") {
            return withReferences(child.value ?? "", rules);
        }

        return [child.type === "image" ? { ...child, url: absoluteUpload(child.url ?? "", rules) } : transformed(child, rules)];
    });

    return { ...node, children: rules.lineBreaks ? withLineBreaks(children) : children };
};

/** The Markdown plugin for one set of rules. */
export const hostTextPlugin = (rules: HostTextRules) => () => (tree: MarkdownNode) => transformed(tree, rules);
