import type { ComponentProps, FC } from "react";
import type { Components, ExtraProps } from "streamdown";
import { defaultComponents } from "streamdown";

import { fileOfCode, fileOfHref, FileReferenceContext, useFileReference } from "../utils/file-reference";
import { ChatCode, ChatTable } from "./chat-markdown";

type BlockTag = "blockquote" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "ol" | "p" | "ul";
type BlockProps<Tag extends BlockTag> = ComponentProps<Tag> & ExtraProps;

/**
 * Wraps one of Streamdown's block renderers so the browser picks that block's
 * direction from its own first strong character (`dir="auto"`). A reply that
 * mixes Hebrew or Arabic with English then lays out each paragraph the right way
 * round, whatever the UI direction is. Code blocks and tables are left alone.
 */
export const autoDirection = <Tag extends BlockTag>(tag: Tag): FC<BlockProps<Tag>> => {
    // Every block renderer spreads its props onto its element, so `dir` passes through.
    const Default = defaultComponents[tag] as FC<ExtraProps & { dir?: string }>;
    const AutoDirection: FC<BlockProps<Tag>> = (props) => <Default {...props} dir="auto" />;

    AutoDirection.displayName = `AutoDirection(${tag})`;

    return AutoDirection;
};

/** Pass as `components` to a chat `Streamdown`. A stable module-level object, so memoised renderers are not disturbed. */
export const chatMarkdownComponents: Components = {
    blockquote: autoDirection("blockquote"),
    code: ChatCode,
    h1: autoDirection("h1"),
    h2: autoDirection("h2"),
    h3: autoDirection("h3"),
    h4: autoDirection("h4"),
    h5: autoDirection("h5"),
    h6: autoDirection("h6"),
    ol: autoDirection("ol"),
    p: autoDirection("p"),
    table: ChatTable,
    ul: autoDirection("ul"),
};

type ImageProps = ComponentProps<"img"> & ExtraProps;

/**
 * An image the reply wrote as Markdown, shown as the Markdown it is. A coding agent's text is untrusted: its
 * `![](https://…/?q=…)` would be fetched by the reader's browser (a way to leak what the agent read), and a path
 * names no image the page can load. The files an agent shows are separate attachments the backend saved
 * (`backend/lunora/acp/`), so nothing is lost by not loading these.
 */
// eslint-disable-next-line react-refresh/only-export-components -- private to this module, which exports renderer maps rather than components
const LiteralImage: FC<ImageProps> = ({ alt, src }) => (
    <span className="text-muted-foreground break-all">{`![${alt ?? ""}](${typeof src === "string" ? src : ""})`}</span>
);

type CodeProps = ComponentProps<typeof ChatCode>;
type LinkProps = ComponentProps<"a"> & ExtraProps;

/** Inline code that names a file, drawn by the app as something to open (`file-reference.ts`); every other code as usual. */
// eslint-disable-next-line react-refresh/only-export-components -- private to this module, as above
const HostCode: FC<CodeProps> = (props) => {
    const { children, "data-block": block } = props;
    const renderFile = useFileReference();
    const reference = renderFile !== null && block === undefined && typeof children === "string" ? fileOfCode(children) : undefined;
    const code = <ChatCode {...props} />;

    return reference === undefined ? code : (renderFile?.(reference, code) ?? code);
};

const DefaultLink = defaultComponents.a as FC<LinkProps>;

/** A link whose address is a path in the agent's folder: the page has no such address, so the app opens the file. */
// eslint-disable-next-line react-refresh/only-export-components -- private to this module, as above
const HostLink: FC<LinkProps> = (props) => {
    const { children, href } = props;
    const renderFile = useFileReference();
    const reference = renderFile !== null && href !== undefined ? fileOfHref(href) : undefined;

    // A name inside the link is the link's own: drawn as one more thing to press, a single press would do both.
    const label = <FileReferenceContext value={null}>{children}</FileReferenceContext>;

    return (reference === undefined ? null : renderFile?.(reference, label)) ?? <DefaultLink {...props}>{label}</DefaultLink>;
};

/** {@link chatMarkdownComponents} for a coding agent's reply on the user's computer: no Markdown image is loaded, and a file it names can be opened. */
export const hostMarkdownComponents: Components = { ...chatMarkdownComponents, a: HostLink, code: HostCode, img: LiteralImage };
