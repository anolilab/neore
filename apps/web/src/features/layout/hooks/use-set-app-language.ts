"use client";

import { useMutation } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

/**
 * Stores the language the person uses the app in (`userSettings.appLanguage`), which the mails they did not ask for are written in.
 * Not `userSettings.language`, the language of the AI's replies.
 */
export const useSetAppLanguage = () => {
    const crpc = useCRPC();

    return useMutation(crpc.email.language.setAppLanguage.mutationOptions());
};
