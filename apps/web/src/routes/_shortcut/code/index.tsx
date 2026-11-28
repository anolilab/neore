import { useLingui } from "@lingui/react/macro";
import { createFileRoute } from "@tanstack/react-router";
import type { CSSProperties } from "react";

import RouteErrorBoundary from "@/components/error-boundaries/route-error-boundary";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import CodeShell from "@/features/code/components/code-shell";
import SiteHeader from "@/features/layout/components/site-header";

const HEADER_STYLE = { "--header-height": "calc(var(--spacing) * 10)" } as CSSProperties;

const CodePage = () => {
    const { t } = useLingui();
    const { authClient } = useAuth();
    const { data: session } = authClient.useSession();

    return (
        <div className="flex h-full min-h-0 w-full flex-col" style={HEADER_STYLE}>
            <SiteHeader notch={false} title={t`Code`} workspaceSwitch />
            <div className="flex min-h-0 flex-1">
                {/* A guest who signs in becomes another account without a reload: the shell starts over for it, so its first phone
                    view and the setup checklist are that account's own, not the ones settled for the guest. */}
                <CodeShell key={session?.user?.id} />
            </div>
        </div>
    );
};

export const Route = createFileRoute("/_shortcut/code/")({
    component: () => (
        <RouteErrorBoundary routeName="/code">
            <CodePage />
        </RouteErrorBoundary>
    ),
});
