import { msg } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";

import SsoSignIn from "@/features/auth/components/auth/sso-sign-in";
import { seo } from "@/lib/seo";

export const Route = createFileRoute("/auth/sso")({
    component: SsoSignIn,
    head: ({ match }) => {
        return {
            meta: seo({ noIndex: true, title: match.context.i18n._(msg`Single sign-on`) }),
        };
    },
});
