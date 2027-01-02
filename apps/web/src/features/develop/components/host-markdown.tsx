"use client";

import { useLingui } from "@lingui/react/macro";
import { hostMarkdownComponents } from "@neore/ui/components/chat-markdown-components";
import { BASIC_STREAMDOWN_PLUGINS } from "@neore/ui/hooks/use-streamdown-plugins";
import type { ComponentProps } from "react";
import { createContext, use, useMemo, useState } from "react";
import { defaultRemarkPlugins, Streamdown } from "streamdown";

import { ErrorBoundary } from "@/components/error-boundary";

import { hostTextPlugin, uploadOf } from "../lib/host-text";
import { isCostlyMarkdown } from "../lib/markdown-cost";
import type { PullRequestAddress } from "../lib/use-develop";
import { HostTextContext, useMediaUrl } from "../lib/use-media";

const PlainText = ({ text }: { text: string }) => <pre className="ph-no-capture font-sans text-sm/relaxed wrap-anywhere whitespace-pre-wrap">{text}</pre>;

/** The comment a text belongs to, or `null` for a description: a host finds an upload by the text it is in. */
const CommentContext = createContext<string | null>(null);

const LiteralImage = hostMarkdownComponents.img as (props: ComponentProps<"img">) => React.ReactNode;

/** An upload of the pull request, or the text it was written as while there is no way to load it. */
const Upload = ({ address, alt, isVideo, url }: { address: PullRequestAddress; alt: string; isVideo: boolean; url: string }) => {
    const { t } = useLingui();
    const { isUnavailable, src } = useMediaUrl(address, use(CommentContext), url);
    // By address: a new ticket is another try.
    const [failed, setFailed] = useState<string | undefined>();

    if (isUnavailable || (src !== undefined && failed === src)) {
        return <LiteralImage alt={alt} src={url} />;
    }

    if (isVideo) {
        return (
            // eslint-disable-next-line jsx-a11y/media-has-caption -- someone's upload on the host: it comes without captions
            <video
                aria-label={alt === "" ? t`Uploaded video` : alt}
                className="my-2 max-h-[32rem] max-w-full rounded-lg"
                controls
                onError={() => setFailed(src)}
                playsInline
                preload="metadata"
                src={src}
            />
        );
    }

    return (
        <img
            alt={alt === "" ? t`Uploaded image` : alt}
            className="my-2 max-h-[32rem] max-w-full rounded-lg"
            loading="lazy"
            onError={() => setFailed(src)}
            src={src}
        />
    );
};

/** An image that was uploaded with this pull request is shown; any other stays text: loading it would tell its server who is reading. */
const HostImage = ({ alt, src }: ComponentProps<"img">) => {
    const text = use(HostTextContext);
    const upload = text?.address !== undefined && typeof src === "string" ? uploadOf(src, text.rules) : null;

    return upload === null || text?.address === undefined ? (
        <LiteralImage alt={alt} src={src} />
    ) : (
        <Upload address={text.address} alt={alt ?? ""} {...upload} />
    );
};

/** A stable module-level object, so the renderers are not made anew. */
const COMPONENTS = { ...hostMarkdownComponents, img: HostImage };
const DEFAULT_PLUGINS = Object.values(defaultRemarkPlugins);

/**
 * Markdown anyone could have written on the host. Streamdown strips scripts and unsafe HTML and asks before a link is followed,
 * and an image stays the text it was written as: loading one would tell its server who is reading. Only an upload of the pull request
 * itself is shown, read through the backend (`lib/use-media.ts`). References become links by the rules the backend sends for the host
 * ({@link HostTextContext}).
 *
 * Diagrams and math stay code for the same reason, so only the basic plugins are given: a diagram can load an image of its own,
 * and a formula can be placed over someone else's text.
 */
const HostMarkdown = ({ commentId = null, text }: { commentId?: string | null; text: string }) => {
    const rules = use(HostTextContext)?.rules;
    // Streamdown reads a text again when this list is another one.
    const remarkPlugins = useMemo(() => (rules === undefined ? DEFAULT_PLUGINS : [...DEFAULT_PLUGINS, hostTextPlugin(rules)]), [rules]);
    const plain = <PlainText text={text} />;

    if (isCostlyMarkdown(text)) {
        return plain;
    }

    return (
        <ErrorBoundary fallback={() => plain} showToast={false}>
            <CommentContext value={commentId}>
                <Streamdown
                    className="ph-no-capture text-sm wrap-anywhere"
                    components={COMPONENTS}
                    mode="static"
                    plugins={BASIC_STREAMDOWN_PLUGINS}
                    remarkPlugins={remarkPlugins}
                >
                    {text}
                </Streamdown>
            </CommentContext>
        </ErrorBoundary>
    );
};

export default HostMarkdown;
