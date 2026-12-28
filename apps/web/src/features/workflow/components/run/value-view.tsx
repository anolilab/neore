import { Trans, useLingui } from "@lingui/react/macro";
import { cutText } from "@neore/ai/utils/cut-text";
import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { Button } from "@ui/components/button";
import { useState } from "react";

import { showError } from "@/lib/toast";

import { imageUrlOfOutput, videoUrlOfOutput } from "../../utils/video-frame";

/** Longer values open cut, so a large result does not hold up the page; Copy always takes the whole. */
const SHOWN_CHARS = 4000;

export const textOfValue = (value: unknown): string => (typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? ""));

const mediaOf = (value: unknown): { kind: "image" | "video"; url: string } | undefined => {
    if (typeof value !== "object") {
        return undefined;
    }

    const video = videoUrlOfOutput(value);
    const image = video === undefined ? imageUrlOfOutput(value) : undefined;

    if (video !== undefined) {
        return { kind: "video", url: video };
    }

    return image === undefined ? undefined : { kind: "image", url: image };
};

/** A step's prompt or result: its picture or clip when it is one, and its text or JSON with a copy button. */
const ValueView = ({ heading: Heading, label, value }: { heading: "h2" | "h3"; label: string; value: unknown }) => {
    const { t } = useLingui();
    const [isWhole, setIsWhole] = useState(false);
    const [isCopied, setIsCopied] = useState(false);
    const text = textOfValue(value);
    const media = mediaOf(value);

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text);
            setIsCopied(true);
        } catch {
            showError(t`Could not copy`);
        }
    };

    return (
        <section aria-label={label} className="space-y-1.5">
            <div className="flex items-center justify-between">
                <Heading className="text-muted-foreground text-xs font-medium">{label}</Heading>
                <Button aria-label={t`Copy ${label}`} className="size-7" onClick={copy} size="icon" variant="ghost">
                    {isCopied ? <CheckIcon aria-hidden="true" className="size-3.5" /> : <CopyIcon aria-hidden="true" className="size-3.5" />}
                </Button>
            </div>
            {media?.kind === "image" && <img alt={label} className="max-h-64 rounded-lg object-contain" src={media.url} />}
            {/* eslint-disable-next-line jsx-a11y/media-has-caption -- a generated clip has no captions */}
            {media?.kind === "video" && <video className="max-h-64 rounded-lg" controls src={media.url} />}
            <pre className="surface-well max-h-96 overflow-auto rounded-lg p-3 text-xs whitespace-pre-wrap">{isWhole ? text : cutText(text, SHOWN_CHARS)}</pre>
            {!isWhole && text.length > SHOWN_CHARS && (
                <Button
                    onClick={() => {
                        setIsWhole(true);
                    }}
                    size="sm"
                    variant="ghost"
                >
                    <Trans>Show all</Trans>
                </Button>
            )}
        </section>
    );
};

export default ValueView;
