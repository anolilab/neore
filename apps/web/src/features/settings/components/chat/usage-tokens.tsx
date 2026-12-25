import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

const formatTokens = (count: number, locale: string): string => new Intl.NumberFormat(locale, { maximumFractionDigits: 1, notation: "compact" }).format(count);

/** A token count and, under it, how much of it was thinking. A count no reply reported thinking for shows none: unknown is not zero. */
export const UsageTokens: FC<{ reasoningTokens?: number; tokens: number }> = ({ reasoningTokens, tokens }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const thinking = reasoningTokens === undefined ? undefined : formatTokens(reasoningTokens, locale);

    return (
        <>
            {formatTokens(tokens, locale)}
            {thinking !== undefined && <span className="text-muted-foreground block text-xs">{t`${thinking} thinking`}</span>}
        </>
    );
};
