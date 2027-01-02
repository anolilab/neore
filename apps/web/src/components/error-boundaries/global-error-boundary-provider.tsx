"use client";

import { Trans } from "@lingui/react/macro";
import { Button, buttonVariants } from "@neore/ui/components/button";
import { StatusMessage } from "@neore/ui/components/status-message";
import cn from "@neore/ui/utils/cn";
import type { ErrorInfo, ReactNode } from "react";
import { useEffect, useState } from "react";

import { captureException } from "@/lib/analytics/posthog-client";
import ConsentHost from "@/lib/consent/consent-host";
import { UserErrorMessage } from "@/lib/localized-message";
import { showError } from "@/lib/toast";

import { ErrorBoundary } from "../error-boundary";
import { PLAIN_TITLE } from "../plain-page";

interface GlobalErrorBoundaryProviderProperties {
    children: ReactNode;
}

/**
 * How many entries a storage holds, for an error report: never their values (what the person wrote) nor their keys,
 * which name accounts and chats (`neore-draft:<user>:<chat>`). `undefined` when the storage cannot be read.
 */
export const storageSize = (getStorage: () => Storage): number | undefined => {
    try {
        return getStorage().length;
    } catch {
        return undefined;
    }
};

const GlobalErrorBoundaryProvider = ({ children }: GlobalErrorBoundaryProviderProperties) => {
    const [isOnline, setIsOnline] = useState(true);
    // Identifies the error occurrence for support. Minted when the boundary
    // catches, not while rendering the fallback — `Date.now()` in render would
    // hand out a different id on every re-paint of the same crash.
    const [errorId, setErrorId] = useState<string | null>(null);

    // Network status for the fallback's note. The banner (`OfflineBanner`) tells a working app it is offline.
    useEffect(() => {
        // Read the real state after mount: `navigator` is not the same on the server.
        setIsOnline(navigator.onLine);

        const handleOnline = () => setIsOnline(true);
        const handleOffline = () => setIsOnline(false);

        globalThis.addEventListener("online", handleOnline);
        globalThis.addEventListener("offline", handleOffline);

        return () => {
            globalThis.removeEventListener("online", handleOnline);
            globalThis.removeEventListener("offline", handleOffline);
        };
    }, []);

    // Global unhandled promise rejection handler
    useEffect(() => {
        const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
            // A superseded view transition is not an error.
            //
            // With the router's `defaultViewTransition` on, every navigation
            // that interrupts an in-flight transition rejects with
            // `AbortError: Transition was skipped` — the browser reporting that
            // it did the right thing. Treated as a failure it becomes an error
            // toast in the user's face and a PostHog `$exception`, ~150 of each
            // in one short session, which buries the reports that matter.
            const { reason } = event;

            if (reason instanceof Error && reason.name === "AbortError" && reason.message === "Transition was skipped") {
                event.preventDefault();

                return;
            }

            console.error("Unhandled promise rejection:", event.reason);

            // Convert to proper error
            const error = event.reason instanceof Error ? event.reason : new Error(String(event.reason));

            // Show user-friendly error
            showError(error);

            // Send error to PostHog
            captureException(error, {
                errorType: "unhandled-promise-rejection",
                isOnline,
                timestamp: new Date().toISOString(),
                url: globalThis.location.href,
                userAgent: navigator.userAgent,
            });

            // Prevent default browser error handling
            event.preventDefault();
        };

        globalThis.addEventListener("unhandledrejection", handleUnhandledRejection);

        return () => {
            globalThis.removeEventListener("unhandledrejection", handleUnhandledRejection);
        };
    }, [isOnline]);

    // Global error handler for JavaScript errors
    useEffect(() => {
        const handleError = (event: ErrorEvent) => {
            // Ignore ResizeObserver warnings - these are harmless browser warnings, not real errors
            // This is a known browser issue: https://github.com/WICG/resize-observer/issues/38
            if (event.message?.includes("ResizeObserver loop completed with undelivered notifications")) {
                return;
            }

            // Handle null/undefined errors gracefully (often from aborted requests or network issues)
            if (event.error === null || event.error === undefined) {
                return;
            }

            console.error("Global JavaScript error:", event.error);

            const error = event.error instanceof Error ? event.error : new Error(event.message || "Unknown error");

            // Show user-friendly error
            showError(error);

            // Send error to PostHog
            captureException(error, {
                colno: event.colno,
                errorType: "javascript-error",
                filename: event.filename,
                isOnline,
                lineno: event.lineno,
                timestamp: new Date().toISOString(),
                url: globalThis.location.href,
                userAgent: navigator.userAgent,
            });
        };

        globalThis.addEventListener("error", handleError);

        return () => {
            globalThis.removeEventListener("error", handleError);
        };
    }, [isOnline]);

    const handleGlobalError = (error: Error, errorInfo: ErrorInfo) => {
        setErrorId(`global_${Date.now().toString(36)}`);

        console.group("🌍 Global Error Boundary");
        console.error("Error:", error);
        console.error("Error Info:", errorInfo);
        console.error("Online Status:", isOnline);
        console.groupEnd();

        // Send comprehensive error report to PostHog
        captureException(error, {
            componentStack: errorInfo.componentStack,
            context: {
                isOnline,
                // Counts only: values hold unsent drafts and prompts, and keys name accounts and chats.
                localStorageSize: storageSize(() => globalThis.localStorage),
                sessionStorageSize: storageSize(() => globalThis.sessionStorage),
                timestamp: new Date().toISOString(),
                url: globalThis.location.href,
                userAgent: navigator.userAgent,
            },
            errorBoundary: "global",
            errorType: "react-error-boundary",
        });
    };

    const renderGlobalFallback = (error: Error) => {
        const displayErrorId = errorId ?? "…";
        const handleReload = () => {
            globalThis.location.reload();
        };

        return (
            // Outside the router, so nothing here may be a router link.
            <main className="bg-background text-foreground flex min-h-dvh items-center text-base">
                {/* The app that loads the consent code is gone, and PostHog does not start without the stored choice: read it here,
                    so the crash is still reported for a visitor who accepted. */}
                <ConsentHost headless />
                <div className="mx-auto w-full max-w-3xl px-5 py-16">
                    <h1 className={PLAIN_TITLE}>
                        <Trans>Something went wrong</Trans>
                    </h1>
                    <p className="text-muted-foreground mt-4 text-lg text-pretty">
                        <UserErrorMessage error={error} />
                    </p>
                    <StatusMessage className="mt-4 text-lg font-medium">
                        {!isOnline && <Trans>You&apos;re offline. Please check your connection.</Trans>}
                    </StatusMessage>
                    <div className="mt-8 flex flex-wrap gap-3">
                        <Button onClick={handleReload} size="xl">
                            <Trans>Reload the page</Trans>
                        </Button>
                        <a className={cn(buttonVariants({ size: "xl", variant: "outline" }))} href="/">
                            <Trans>Main page</Trans>
                        </a>
                    </div>
                    <p className="text-muted-foreground mt-12 text-sm">
                        <Trans>If this problem persists, please contact support.</Trans>{" "}
                        <Trans>
                            Error ID: <code>{displayErrorId}</code>
                        </Trans>
                    </p>
                </div>
            </main>
        );
    };

    return (
        <ErrorBoundary
            fallback={renderGlobalFallback}
            isReportedByOnError
            onError={handleGlobalError}
            showToast={false} // We handle our own notifications
        >
            {children}
        </ErrorBoundary>
    );
};

export default GlobalErrorBoundaryProvider;
