import { useLingui } from "@lingui/react/macro";
import { CONNECTOR_SIGN_IN_FLAG } from "@neore/backend/agent/connector-state-shape";
import { api } from "@neore/backend/api";
import { isSafeReturnTo } from "@neore/backend/connectors/return-to";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";

export interface SignedOutConnector {
    kind: "error" | "signed_out";
    name: string;
    slug: string;
}

/**
 * The person's connectors that need signing in again. A plain read after first paint (the chat draws without it), not a live
 * one: the sign-in leaves the page and comes back to it. Nothing at all unless the rollout flag is on for the person.
 *
 * `freshOnMount` is for a card under a reply, whose run may have just signed a connector out: the list another component
 * read a moment ago is out of date, so it is read again, and `isLoaded` holds only for that newer answer.
 */
export const useSignedOutConnectors = ({ freshOnMount = false }: { freshOnMount?: boolean } = {}): {
    connectors: SignedOutConnector[];
    enabled: boolean;
    isLoaded: boolean;
} => {
    const crpc = useCRPC();
    const enabled = useFeatureFlagEnabled(CONNECTOR_SIGN_IN_FLAG) === true;
    const afterFirstPaint = useAfterFirstPaint();
    const { data, isFetchedAfterMount } = useQuery({
        ...crpc.connectors.signed_out.listMySignedOutConnectors.queryOptions({}, { live: false }),
        enabled: enabled && afterFirstPaint,
        ...(freshOnMount && { refetchOnMount: "always" as const }),
    });

    return { connectors: data ?? [], enabled, isLoaded: freshOnMount ? isFetchedAfterMount : data !== undefined };
};

/** Starts the sign-in of a catalogue connector and leaves for the provider; the callback page comes back to this chat. */
export const useConnectorSignIn = (): { signIn: (slug: string) => void; startingSlug: string | undefined } => {
    const { t } = useLingui();
    const start = useMutation(useLunoraActionOptions(api.connectors.oauth.startConnectorOAuth));

    const signIn = (slug: string): void => {
        // The chat's own path; the server keeps it only if it is `/chat/<id>`, and the callback page checks it again.
        const { pathname } = globalThis.location;

        start.mutate(
            { connectorSlug: slug, ...(isSafeReturnTo(pathname) && { returnTo: pathname }) },
            {
                onError: (error) => {
                    toast.error(error instanceof Error && error.message ? error.message : t`Failed to start the connection`);
                },
                onSuccess: ({ url }) => {
                    globalThis.location.assign(url);
                },
            },
        );
    };

    return { signIn, startingSlug: start.isPending ? start.variables?.connectorSlug : undefined };
};
