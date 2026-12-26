import { Trans } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useQueryErrorResetBoundary } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { LinkButton } from "./link-button";
import { PLAIN_TITLE } from "./plain-page";

const ErrorComponent = ({ error }: { error: unknown }) => {
    const router = useRouter();
    // Narrow the from prop type for better TS performance
    const fromRoute: "/chat/$threadId" | "/dashboard" | "/auth/sign-in" = "/chat/$threadId";

    const queryClientErrorBoundary = useQueryErrorResetBoundary();

    useEffect(() => {
        queryClientErrorBoundary.reset();
    }, [queryClientErrorBoundary]);

    return (
        <div className="text-foreground mx-auto w-full max-w-3xl px-5 py-16 text-base md:py-28">
            <div role="alert">
                <h1 className={PLAIN_TITLE}>
                    <Trans>This page could not be loaded</Trans>
                </h1>
                <p className="text-muted-foreground mt-4 text-lg text-pretty">
                    <Trans>Something went wrong on our side. Please try again in a moment.</Trans>
                </p>
            </div>
            <div className="mt-8 flex flex-wrap gap-3">
                <Button
                    onClick={() => {
                        void router.invalidate();
                    }}
                    size="xl"
                >
                    <Trans>Try again</Trans>
                </Button>
                <LinkButton from={fromRoute} size="xl" to="/" variant="outline">
                    <Trans>Main page</Trans>
                </LinkButton>
            </div>
            {import.meta.env.DEV ? (
                <details className="mt-10">
                    <summary className="w-fit cursor-pointer py-2 underline underline-offset-4">
                        <Trans>View error details</Trans>
                    </summary>
                    <p className="mt-2">{error instanceof Error ? error.message : String(error)}</p>
                    <pre className="mt-4 overflow-x-auto text-sm whitespace-pre-wrap">{error instanceof Error && error.stack}</pre>
                </details>
            ) : null}
        </div>
    );
};

export default ErrorComponent;
