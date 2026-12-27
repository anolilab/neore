"use client";

import { useLingui } from "@lingui/react";
import { useEffect } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { isSupportedLocale } from "@/functions/update-locale";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";

import { useSetAppLanguage } from "../hooks/use-set-app-language";

/** The sign-in this browser last compared the stored language for. Kept past a reload, so two devices in different languages do not take turns on every page load. */
const CHECKED_KEY = "neore.app-language-checked";

const wasChecked = (sessionId: string): boolean => {
    try {
        return localStorage.getItem(CHECKED_KEY) === sessionId;
    } catch {
        // Without storage it cannot be known, and leaving the language alone is the safe answer.
        return true;
    }
};

const setChecked = (sessionId: string): void => {
    try {
        localStorage.setItem(CHECKED_KEY, sessionId);
    } catch {
        // Nothing to keep it in.
    }
};

const AppLanguageWatch = ({ sessionId }: { sessionId: string }) => {
    const { i18n } = useLingui();
    const { data: settings } = useUserSettings();
    const { mutate } = useSetAppLanguage();
    const stored = settings?.appLanguage;
    const isLoaded = settings !== undefined;
    const { locale } = i18n;

    useEffect(() => {
        if (!isLoaded || wasChecked(sessionId) || !isSupportedLocale(locale)) {
            return;
        }

        setChecked(sessionId);

        // A language another device wrote since is not flipped back on every visit: only this sign-in's first look decides.
        if (stored !== locale) {
            mutate({ language: locale });
        }
    }, [isLoaded, locale, mutate, sessionId, stored]);

    return null;
};

/**
 * Keeps `userSettings.appLanguage` equal to the language the app is shown in: once per sign-in, when it is missing or differs. Picking
 * a language in the menu writes it at once (`nav-user.tsx`). Starts after first paint and from settings the app has already loaded, so
 * it adds no request to the first screen; a guest has no account to write to.
 */
const AppLanguageSync = () => {
    const isReady = useAfterFirstPaint();
    const { data: session } = useAuthSession();
    const sessionId = session?.session.id;

    return isReady && sessionId !== undefined && session?.user.isAnonymous !== true ? <AppLanguageWatch key={sessionId} sessionId={sessionId} /> : null;
};

export default AppLanguageSync;
