"use client";

import { skipToken, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { authClient } from "@/lib/auth/client";
import { useCRPC } from "@/lib/lunora/crpc";

import { isRequestNoun, useChosenRequestNoun } from "../lib/use-request-noun";

/** Holds the word the signed-in person chose where every sentence finds it (`use-request-noun.ts`), so that none reads the settings itself. */
const RequestNounSync = () => {
    const crpc = useCRPC();
    const isPainted = useAfterFirstPaint();
    const userId = authClient.useSession().data?.user.id;
    const { data } = useQuery(crpc.auth.functions.getUserSettings.queryOptions(isPainted && userId !== undefined ? {} : skipToken));
    const chosen = userId === undefined ? undefined : data?.requestNoun;

    useEffect(() => {
        useChosenRequestNoun.setState({ noun: isRequestNoun(chosen) ? chosen : null });
    }, [chosen]);

    return null;
};

export default RequestNounSync;
