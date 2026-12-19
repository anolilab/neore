"use client";

/**
 * The web app's call for `useRestoredOwnText` (`@neore/client-runtime`): the caller's own sensitive terms put back into the messages
 * of a shared thread that still hold their placeholders. The action reads them on the caller's own shard.
 */
import { api } from "@neore/backend/api";
import { useRestoredOwnText as useRestoredOwnTextWith } from "@neore/client-runtime";
import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";

import { useLunoraActionOptions } from "@/lib/lunora/crpc";

const useRestoredOwnText = <MESSAGE>(messages: MESSAGE[]): MESSAGE[] => {
    const { mutateAsync: restoreOwnText } = useMutation(useLunoraActionOptions(api.chat.sensitive_terms_store.restoreOwnText));
    const restore = useCallback(async (texts: string[]) => await restoreOwnText({ texts }), [restoreOwnText]);

    return useRestoredOwnTextWith(messages, restore);
};

export default useRestoredOwnText;
