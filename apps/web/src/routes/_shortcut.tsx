import { Trans } from "@lingui/react/macro";
import { Authenticated, AuthLoading, Unauthenticated } from "@lunora/react";
import { createFileRoute } from "@tanstack/react-router";

import SignInRedirect from "@/features/auth/components/sign-in-redirect";
import UnauthenticatedGate from "@/features/auth/components/unauthenticated-gate";
import RailLayout from "@/features/layout/components/rail-layout";

// A live region, so a screen reader hears that the page is loading or on its way to sign-in.
const ShortcutLoading = () => (
    <div role="status">
        <Trans>Loading...</Trans>
    </div>
);

export const Route = createFileRoute("/_shortcut")({
    staleTime: 30_000,
    preloadStaleTime: 30_000,
    gcTime: 10 * 60 * 1000,
    component: () => (
        <>
            <AuthLoading>
                <ShortcutLoading />
            </AuthLoading>
            <Unauthenticated>
                {/* A guest session when registration is open; under invite-only these pages need an account, so sign in. */}
                <UnauthenticatedGate
                    loading={<ShortcutLoading />}
                    signedOut={
                        <SignInRedirect>
                            <ShortcutLoading />
                        </SignInRedirect>
                    }
                />
            </Unauthenticated>
            <Authenticated>
                <RailLayout />
            </Authenticated>
        </>
    ),
});
