"use client";

import { CircleNotchIcon } from "@phosphor-icons/react";
import { useIsRestoring } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import useOnSuccessTransition from "@/features/auth/hooks/use-success-transition";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";

const AuthCallback = ({ redirectTo }: { redirectTo?: string }) => {
    const { persistClient } = useAuth();

    const isRestoring = useIsRestoring();
    const isRedirecting = useRef(false);

    const { onSuccess } = useOnSuccessTransition({ redirectTo });

    useEffect(() => {
        if (isRedirecting.current) {
            return;
        }

        if (!persistClient) {
            isRedirecting.current = true;
            void onSuccess();

            return;
        }

        if (isRestoring) {
            return;
        }

        isRedirecting.current = true;
        void onSuccess();
    }, [isRestoring, persistClient, onSuccess]);

    return <CircleNotchIcon className="text-muted-foreground mx-auto animate-spin" />;
};

export default AuthCallback;
