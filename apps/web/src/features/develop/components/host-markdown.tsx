"use client";

import { hostMarkdownComponents } from "@neore/ui/components/chat-markdown-components";
import { BASIC_STREAMDOWN_PLUGINS } from "@neore/ui/hooks/use-streamdown-plugins";
import { Streamdown } from "streamdown";

import { ErrorBoundary } from "@/components/error-boundary";

import { isCostlyMarkdown } from "../lib/markdown-cost";

const PlainText = ({ text }: { text: string }) => <pre className="font-sans text-sm/relaxed wrap-anywhere whitespace-pre-wrap">{text}</pre>;

/**
 * Markdown anyone could have written on the host. Streamdown strips scripts and unsafe HTML and asks before a link is followed,
 * and an image stays the text it was written as: loading one would tell its server who is reading.
 *
 * Diagrams and math stay code for the same reason, so only the basic plugins are given: a diagram can load an image of its own,
 * and a formula can be placed over someone else's text.
 */
const HostMarkdown = ({ text }: { text: string }) => {
    const plain = <PlainText text={text} />;

    if (isCostlyMarkdown(text)) {
        return plain;
    }

    return (
        <ErrorBoundary fallback={() => plain} showToast={false}>
            <Streamdown className="text-sm wrap-anywhere" components={hostMarkdownComponents} mode="static" plugins={BASIC_STREAMDOWN_PLUGINS}>
                {text}
            </Streamdown>
        </ErrorBoundary>
    );
};

export default HostMarkdown;
