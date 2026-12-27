import { FileTextIcon, QuotesIcon, XIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

import type { PageContext } from "@/page-context/build";
import { estimateTokens } from "@/page-context/build";
import type { PageOffer } from "@/page-context/page-offer";

const hostOf = (url: string): string => {
    try {
        return new URL(url).hostname;
    } catch {
        return url;
    }
};

interface PageCardProps {
    icon: ReactNode;
    onRemove: () => void;
    /** What the card is called to a screen reader before its title. */
    prefix: string;
    removeLabel: string;
    subtitle: string;
    title: string;
}

/** A page in the message box: its title, where it is from and how much of it, with a way to drop it. */
function PageCard({ icon, onRemove, prefix, removeLabel, subtitle, title }: PageCardProps) {
    // Padding, not margin: a margin on the first child would collapse out of the card and leave the edge touching.
    return (
        <div className="p-2 pb-0">
            <div className="border-border flex items-center gap-2.5 rounded-xl border px-3 py-2">
                <span aria-hidden="true" className="text-muted-foreground shrink-0">
                    {icon}
                </span>
                <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-semibold" title={title}>
                        <span className="sr-only">{prefix}</span>
                        {title}
                    </p>
                    <p className="text-muted-foreground truncate text-xs">{subtitle}</p>
                </div>
                <button
                    aria-label={removeLabel}
                    className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring flex size-8 shrink-0 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:outline-none"
                    onClick={onRemove}
                    type="button"
                >
                    <XIcon aria-hidden="true" className="size-4" />
                </button>
            </div>
        </div>
    );
}

interface PageOfferCardProps {
    offer: PageOffer;
    onRemove: () => void;
}

/** The page on offer. Nothing of it is read until the person sends. */
export function PageOfferCard({ offer, onRemove }: PageOfferCardProps) {
    return (
        <PageCard
            icon={<FileTextIcon className="size-4" />}
            onRemove={onRemove}
            prefix="Page offered: "
            removeLabel="Remove page"
            subtitle={`${offer.host} · whole page`}
            title={offer.title}
        />
    );
}

interface PageContextChipProps {
    context: PageContext;
    onRemove: () => void;
}

/** The page that will go with the next message, with a way to drop it. */
export function PageContextChip({ context, onRemove }: PageContextChipProps) {
    const kind = context.text ? "Page" : "Selection";
    const tokens = estimateTokens(context);

    return (
        <PageCard
            icon={context.text ? <FileTextIcon className="size-4" /> : <QuotesIcon className="size-4" />}
            onRemove={onRemove}
            prefix={`${kind} attached: `}
            removeLabel={`Remove attached ${kind.toLowerCase()}`}
            subtitle={`${hostOf(context.url)} · ${kind}, ~${tokens.toLocaleString()} tokens`}
            title={context.title}
        />
    );
}
