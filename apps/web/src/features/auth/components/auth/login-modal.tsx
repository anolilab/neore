"use client";

import { useLingui } from "@lingui/react/macro";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@neore/ui/components/responsive-dialog";
import type { FC } from "react";
import { useEffect, useRef } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";

import AuthCard from "./auth-card";

interface LoginModalProperties {
    onOpenChange: (open: boolean) => void;
    open: boolean;

    /**
     * Where a sign-in that leaves the page (OAuth, magic link) comes back to, and where a password sign-in lands.
     * Pass the current URL to keep the visitor where they are.
     */
    redirectTo?: string;
}

const LoginModal: FC<LoginModalProperties> = ({ onOpenChange, open, redirectTo }) => {
    const { t } = useLingui();
    const { isAnonymous, user } = useIsAnonymous();
    const cardRef = useRef<HTMLDivElement>(null);

    // Track whether the user was unauthenticated: either no session at all, or anonymous.
    // We need to cover both cases because the app can run with or without anonymous sessions.
    const wasUnauthenticatedRef = useRef(!user || isAnonymous);

    // Auto-close modal when user successfully authenticates with a real account
    useEffect(() => {
        const isRealUser = !!user && !isAnonymous;

        if (wasUnauthenticatedRef.current && isRealUser && open) {
            onOpenChange(false);
        }

        wasUnauthenticatedRef.current = !user || isAnonymous;
    }, [user, isAnonymous, open, onOpenChange]);

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogContent
                bottomStickOnMobile={false}
                className="w-full p-0 md:max-w-[420px]"
                // The first thing to focus would be the link to sign-up.
                initialFocus={() => cardRef.current?.querySelector("input") ?? true}
                showCloseButton
            >
                <DialogHeader className="sr-only">
                    <DialogTitle>{t`Login`}</DialogTitle>
                    <DialogDescription>{t`Sign in to your account`}</DialogDescription>
                </DialogHeader>
                <div className="min-h-0 overflow-y-auto overscroll-contain" ref={cardRef}>
                    <AuthCard
                        classNames={{
                            base: "p-6 sm:p-8",
                            title: "text-3xl tracking-[-0.03em]",
                        }}
                        redirectTo={redirectTo}
                        view="SIGN_IN"
                    />
                </div>
            </DialogContent>
        </Dialog>
    );
};

export default LoginModal;
