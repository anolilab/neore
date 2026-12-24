import { msg } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";

import SignedOut from "@/features/auth/components/auth/signed-out";
import { seo } from "@/lib/seo";

export const Route = createFileRoute("/auth/signed-out")({
    component: SignedOut,
    head: ({ match }) => {
        return {
            meta: seo({ noIndex: true, title: match.context.i18n._(msg`Signed out`) }),
        };
    },
});
