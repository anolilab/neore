"use client";

import { Plural, Trans } from "@lingui/react/macro";
import { ArrowSquareOutIcon, PlayIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useState } from "react";

const WWW_PREFIX_RE = /^www\./;

interface VideoResult {
    description?: string;
    embedUrl?: string;
    platform?: "youtube" | "vimeo" | "dailymotion" | "other";
    thumbnailUrl?: string;
    title: string;
    url: string;
}

export interface VideoSearchOutput {
    results: VideoResult[];
    totalResults: number;
}

const extractDomain = (url: string): string => {
    try {
        return new URL(url).hostname.replace(WWW_PREFIX_RE, "");
    } catch {
        return "";
    }
};

/** The platforms whose name the row says. */
const PLATFORMS = new Set(["dailymotion", "vimeo", "youtube"]);

const MAX_VISIBLE = 4;

interface VideoSearchResultsProps {
    output: VideoSearchOutput;
}

const VideoSearchResults: FC<VideoSearchResultsProps> = ({ output }) => {
    const [expanded, setExpanded] = useState(false);

    if (output.results.length === 0) {
        return null;
    }

    const visibleResults = expanded ? output.results : output.results.slice(0, MAX_VISIBLE);
    const hasMore = output.results.length > MAX_VISIBLE;

    return (
        <div className="my-2 w-full max-w-md overflow-hidden rounded-xl border">
            <div className="divide-y">
                {visibleResults.map((result) => {
                    const domain = extractDomain(result.url);

                    return (
                        <a
                            className="group hover:bg-muted/50 flex gap-3 p-2.5 transition-colors"
                            href={result.url}
                            key={result.url}
                            rel="noopener noreferrer"
                            target="_blank"
                        >
                            {/* Thumbnail */}
                            <div className="bg-muted relative size-20 shrink-0 overflow-hidden rounded-md">
                                {result.thumbnailUrl ? (
                                    <img
                                        alt=""
                                        className="size-full object-cover"
                                        loading="lazy"
                                        onError={(e) => {
                                            (e.target as HTMLImageElement).style.display = "none";
                                        }}
                                        src={result.thumbnailUrl}
                                    />
                                ) : null}
                                <div className="absolute inset-0 flex items-center justify-center bg-black/20 opacity-0 transition-opacity group-hover:opacity-100">
                                    <PlayIcon aria-hidden="true" className="size-6 text-white" weight="fill" />
                                </div>
                            </div>

                            {/* Details */}
                            <div className="min-w-0 flex-1">
                                <h4 className="group-hover:text-primary-text line-clamp-2 text-sm font-medium transition-colors">
                                    {result.title}
                                    <span className="sr-only">
                                        {" "}
                                        <Trans>(opens in new tab)</Trans>
                                    </span>
                                </h4>
                                {result.description && <p className="text-muted-foreground mt-0.5 line-clamp-1 text-xs">{result.description}</p>}
                                <div className="mt-1 flex items-center gap-2">
                                    {result.platform && PLATFORMS.has(result.platform) && (
                                        <span className="bg-muted text-muted-foreground rounded px-1 py-0.5 text-xs font-medium capitalize">
                                            {result.platform}
                                        </span>
                                    )}
                                    <span className="text-muted-foreground text-xs">{domain}</span>
                                </div>
                            </div>
                        </a>
                    );
                })}
            </div>
            {hasMore && !expanded && (
                <button
                    className="text-muted-foreground hover:text-foreground flex w-full items-center justify-center gap-1 border-t px-3 py-2 text-xs transition-colors"
                    onClick={() => setExpanded(true)}
                    type="button"
                >
                    <ArrowSquareOutIcon aria-hidden="true" className="size-3" />
                    <Plural one="Show # more video" other="Show # more videos" value={output.results.length - MAX_VISIBLE} />
                </button>
            )}
        </div>
    );
};

export default VideoSearchResults;
