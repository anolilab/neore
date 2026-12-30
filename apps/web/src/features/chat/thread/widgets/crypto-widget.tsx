"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { formatFixed, formatNumber } from "@neore/ui/utils/locale-format";
import { ArrowDownIcon, ArrowUpIcon, MinusIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { memo } from "react";

export interface CryptoData {
    data?: {
        id: string;
        image?: { large?: string; small?: string; thumb?: string };
        lastUpdated?: string;
        marketData?: {
            circulatingSupply?: number;
            currentPrice?: Record<string, number>;
            high24h?: Record<string, number>;
            low24h?: Record<string, number>;
            marketCap?: Record<string, number>;
            maxSupply?: number;
            priceChangePercentage7d?: number;
            priceChangePercentage24h?: number;
            priceChangePercentage30d?: number;
            totalSupply?: number;
            totalVolume?: Record<string, number>;
        };
        name: string;
        symbol: string;
    };
    error?: string;
    success: boolean;
}

const formatLargeNumber = (value: number, locale: string): string => {
    if (value >= 1_000_000_000_000) return `$${(value / 1_000_000_000_000).toFixed(2)}T`;

    if (value >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;

    if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;

    return `$${formatNumber(value, locale)}`;
};

const formatPrice = (value: number, locale: string): string => {
    if (value >= 1000) return formatNumber(value, locale, { maximumFractionDigits: 2, minimumFractionDigits: 2 });

    if (value >= 1) return formatNumber(value, locale, { maximumFractionDigits: 4, minimumFractionDigits: 2 });

    return formatNumber(value, locale, { maximumFractionDigits: 6, minimumFractionDigits: 2 });
};

const getTrendTextClass = (isNeutral: boolean, isPositive: boolean): string => {
    if (isNeutral) {
        return "text-muted-foreground";
    }

    return isPositive ? "text-success-foreground" : "text-destructive";
};

const ChangeChip: FC<{ label: string; locale: string; value?: number }> = ({ label, locale, value }) => {
    if (value == null) {
        return null;
    }

    const isPositive = value >= 0;
    const isNeutral = value === 0;

    return (
        <div className="flex flex-col items-center gap-0.5">
            <span className="text-muted-foreground text-xs">{label}</span>
            <span className={cn("flex items-center gap-0.5 text-xs font-semibold tabular-nums", getTrendTextClass(isNeutral, isPositive))}>
                {isNeutral && <MinusIcon aria-hidden="true" className="size-2.5" />}
                {!isNeutral &&
                    (isPositive ? <ArrowUpIcon aria-hidden="true" className="size-2.5" /> : <ArrowDownIcon aria-hidden="true" className="size-2.5" />)}
                {formatFixed(Math.abs(value), locale, 2)}%
            </span>
        </div>
    );
};

interface CryptoWidgetProps {
    output: CryptoData;
}

const CryptoWidget: FC<CryptoWidgetProps> = memo(({ output }) => {
    const { i18n, t } = useLingui();

    if (!output.success || !output.data) {
        return (
            <div className="border-destructive/30 bg-destructive/10 my-2 w-full max-w-sm overflow-hidden rounded-xl border p-4">
                <p className="text-destructive text-sm">{output.error ?? t`Failed to fetch cryptocurrency data.`}</p>
            </div>
        );
    }

    const { data } = output;
    const md = data.marketData;
    const price = md?.currentPrice?.usd;
    const change24h = md?.priceChangePercentage24h;
    const isPositive = (change24h ?? 0) >= 0;

    return (
        <div className="my-2 w-full max-w-sm overflow-hidden rounded-xl border">
            {/* Header: Coin info + price */}
            <div className="flex items-start justify-between p-4 pb-2">
                <div className="flex items-center gap-2.5">
                    {data.image?.small && (
                        <img
                            alt=""
                            className="size-8 shrink-0 rounded-full"
                            onError={(e) => {
                                (e.target as HTMLImageElement).style.display = "none";
                            }}
                            src={data.image.small}
                        />
                    )}
                    <div className="min-w-0">
                        <h3 className="text-sm font-bold">{data.name}</h3>
                        <p className="text-muted-foreground text-xs uppercase">{data.symbol}</p>
                    </div>
                </div>
                {change24h != null && (
                    <span
                        className={cn(
                            "flex items-center gap-0.5 rounded-full px-2 py-0.5 text-xs font-semibold",
                            isPositive ? "bg-success/10 text-success-foreground" : "bg-destructive/10 text-destructive",
                        )}
                    >
                        {isPositive ? <ArrowUpIcon aria-hidden="true" className="size-3" /> : <ArrowDownIcon aria-hidden="true" className="size-3" />}
                        {formatFixed(Math.abs(change24h), i18n.locale, 2)}%
                    </span>
                )}
            </div>

            {/* Price */}
            {price != null && (
                <div className="px-4 pb-3">
                    <span className="text-2xl font-bold tabular-nums">${formatPrice(price, i18n.locale)}</span>
                </div>
            )}

            {/* Change periods */}
            {md && (md.priceChangePercentage24h != null || md.priceChangePercentage7d != null || md.priceChangePercentage30d != null) && (
                <div className="flex justify-around border-t px-4 py-2.5">
                    <ChangeChip label={t`24h`} locale={i18n.locale} value={md.priceChangePercentage24h} />
                    <ChangeChip label={t`7d`} locale={i18n.locale} value={md.priceChangePercentage7d} />
                    <ChangeChip label={t`30d`} locale={i18n.locale} value={md.priceChangePercentage30d} />
                </div>
            )}

            {/* Market stats */}
            {md && (
                <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 border-t px-4 py-2.5 text-xs">
                    {md.marketCap?.usd != null && (
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">
                                <Trans>Market Cap</Trans>
                            </span>
                            <span className="font-medium tabular-nums">{formatLargeNumber(md.marketCap.usd, i18n.locale)}</span>
                        </div>
                    )}
                    {md.totalVolume?.usd != null && (
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">
                                <Trans>Volume (24h)</Trans>
                            </span>
                            <span className="font-medium tabular-nums">{formatLargeNumber(md.totalVolume.usd, i18n.locale)}</span>
                        </div>
                    )}
                    {md.high24h?.usd != null && (
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">
                                <Trans>24h High</Trans>
                            </span>
                            <span className="font-medium tabular-nums">${formatPrice(md.high24h.usd, i18n.locale)}</span>
                        </div>
                    )}
                    {md.low24h?.usd != null && (
                        <div className="flex justify-between">
                            <span className="text-muted-foreground">
                                <Trans>24h Low</Trans>
                            </span>
                            <span className="font-medium tabular-nums">${formatPrice(md.low24h.usd, i18n.locale)}</span>
                        </div>
                    )}
                    {md.circulatingSupply != null && (
                        <div className="col-span-2 flex justify-between">
                            <span className="text-muted-foreground">
                                <Trans>Circulating Supply</Trans>
                            </span>
                            <span className="font-medium tabular-nums">
                                {formatNumber(md.circulatingSupply, i18n.locale, { maximumFractionDigits: 0 })} {data.symbol.toUpperCase()}
                            </span>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
});

CryptoWidget.displayName = "CryptoWidget";

export default CryptoWidget;
