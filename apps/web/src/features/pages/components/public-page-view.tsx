"use client";

/**
 * The anonymous, read-only view behind `/p/$token`. Outside every app layout,
 * like the shared-thread page: no guest session, no sidebar, nothing that
 * writes. The document arrives with comment marks already stripped
 * (`pages_sharing.getPublicPage`) and is drawn by a non-editable TipTap
 * instance with the canvas extension set — lazy, so the landing chunk stays
 * small.
 */

import { Trans, useLingui } from "@lingui/react/macro";
import type { JSONContent } from "@tiptap/core";
import type { FC } from "react";
import { lazy, Suspense } from "react";

import { PLAIN_TITLE, PlainMessage, PlainPage } from "@/components/plain-page";

const PublicPageContent = lazy(() => import("./public-page-content"));

export interface PublicPage {
    contentJson?: unknown;
    icon: string | null;
    title: string;
    updatedAt: number;
}

const PublicPageView: FC<{ page: PublicPage | null; status: "error" | "ok" | "unavailable" }> = ({ page, status }) => {
    const { i18n, t } = useLingui();

    return (
        <PlainPage>
            {status === "ok" && page ? (
                <article>
                    <h1 className={PLAIN_TITLE}>
                        {page.icon && (
                            <span aria-hidden="true" className="mr-2">
                                {page.icon}
                            </span>
                        )}
                        {page.title || t`Untitled`}
                    </h1>
                    <p className="text-muted-foreground mt-4 mb-10">
                        <Trans>
                            Last updated{" "}
                            <time dateTime={new Date(page.updatedAt).toISOString()} suppressHydrationWarning>
                                {new Intl.DateTimeFormat(i18n.locale, { dateStyle: "long" }).format(page.updatedAt)}
                            </time>
                        </Trans>
                    </p>
                    <Suspense
                        fallback={
                            <p className="text-muted-foreground" role="status">
                                {t`Loading…`}
                            </p>
                        }
                    >
                        <PublicPageContent content={(page.contentJson as JSONContent | undefined) ?? { content: [], type: "doc" }} />
                    </Suspense>
                </article>
            ) : (
                <PlainMessage title={status === "error" ? <Trans>This page could not be loaded</Trans> : <Trans>This page is not available</Trans>}>
                    {status === "error" ? (
                        <Trans>Something went wrong on our side. Please try again in a moment.</Trans>
                    ) : (
                        <Trans>The link may be wrong, or its owner has unpublished or deleted the page.</Trans>
                    )}
                </PlainMessage>
            )}
        </PlainPage>
    );
};

export default PublicPageView;
