import type { I18n } from "@lingui/core";
import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { LunoraClient } from "@lunora/client";
import { connectLiveQueries, createQueryClient, createWsTicketMinter } from "@neore/client-runtime";
import { createRouter as createTanstackRouter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { getGlobalStartContext } from "@tanstack/react-start";
import type { ReactNode } from "react";

import DefaultLoading from "@/components/default-loading";
import GlobalErrorBoundaryProvider from "@/components/error-boundaries/global-error-boundary-provider";
import ErrorComponent from "@/components/error-component";
import NotFound from "@/components/not-found";
import { watchComposerAutofocus } from "@/features/chat/thread/composer-autofocus";
import { withAccessRefusedMark } from "@/features/organization-security/lib/access-refused";
import { getBackendFetch } from "@/lib/auth/backend-fetch";
import { createIdentityProbeFetch } from "@/lib/auth/shared-session";
import env from "@/lib/env";
import { deLocalizeUrl, localizeUrl } from "@/lib/intl/client";
import { parseSearch, stringifySearch } from "@/lib/search-params";
import AnalyticsProvider from "@/providers/analytics-provider";

import routerWithLingui from "./lib/intl/router-plugin";
import { routeTree } from "./routeTree.gen";

// Dev-only: the e2e suite's mocked gateway (see `lib/development-msw.ts`). Compiled out of a build.
if (import.meta.env.DEV && globalThis.window !== undefined) {
    void import("@/lib/development-msw").then(({ startMockedGateway }) => startMockedGateway());
}

declare module "@tanstack/react-router" {
    interface Register {
        router: ReturnType<typeof getRouter>;
    }
}

export interface AppContext {
    i18n: I18n;
    lunoraClient: LunoraClient;
    queryClient: ReturnType<typeof createQueryClient>;
}

export const getRouter = (): ReturnType<typeof createTanstackRouter> => {
    const context = getGlobalStartContext() as { i18n?: I18n; security?: { nonce?: string } } | undefined;
    const i18n = context?.i18n ?? setupI18n();
    // Per-request CSP nonce from `security-middleware.ts` (server only). The
    // router stamps it on every inline script it and React emit — Start's
    // dehydration payload, `<Scripts>`/`<HeadContent>` assets, React's
    // streaming Suspense scripts — and HeadContent writes it to
    // `<meta property="csp-nonce">`, which the client router reads back on
    // hydration. Without it the enforced `script-src` blocks hydration.
    const nonce = context?.security?.nonce;

    // Lunora's identity probe reads ANY non-2xx `get-session` answer as "nobody",
    // so a rate-limited (429) probe settled a signed-in user as unauthenticated
    // and `<Authenticated>` hid the page. Retry it, and when it still fails,
    // THROW: a thrown probe settles as `unreachable`, which keeps the last known
    // identity. Every other request passes through. See `lib/auth/session-read.ts`.
    //
    // In the browser the probe does not make its own read: it joins the one
    // session read better-auth's client makes on the app origin
    // (`lib/auth/shared-session.ts`), so a page load reads the session once,
    // not three times. `undefined` on the server, where nothing may be shared.
    // Both ways to the backend tell when an organization refuses the sign-in (`access-refused.ts`).
    const backendFetch = withAccessRefusedMark(getBackendFetch());
    const lunora = new LunoraClient({
        fetch: createIdentityProbeFetch(backendFetch),
        url: env.VITE_LUNORA_URL,
    });

    const queryClient = createQueryClient();

    // `crpc` queries are live subscriptions in the browser (a no-op on the
    // server, where each query fetches once and is dehydrated).
    // The socket authenticates with a single-use ticket minted per connect,
    // never the JWT (see `lib/lunora/ws-ticket.ts`).
    connectLiveQueries(lunora, queryClient, createWsTicketMinter(env.VITE_LUNORA_URL, backendFetch), {
        dev: import.meta.env.DEV,
    });

    const router = createTanstackRouter({
        context: {
            i18n,
            lunoraClient: lunora,
            queryClient,
        },
        defaultErrorComponent: ({ error }) => <ErrorComponent error={error} />,
        defaultHashScrollIntoView: { behavior: "auto" },
        defaultNotFoundComponent: NotFound,
        defaultPendingComponent: DefaultLoading,
        defaultPendingMinMs: 500,
        // Only show pending component if navigation takes >3000ms (almost never)
        defaultPendingMs: 3000,
        defaultPreload: "intent",
        // Cache Single Source Pattern: Make TanStack Query the authoritative cache
        defaultPreloadStaleTime: 0,
        defaultStructuralSharing: true,
        defaultViewTransition: true,
        // The not-found page is a whole page: inside a layout it would stand under a second header, or between the gate's slats.
        notFoundMode: "root",
        parseSearch,
        rewrite: {
            input: deLocalizeUrl,
            output: localizeUrl,
        },
        routeTree,
        scrollRestoration: false,
        stringifySearch,
        ...(nonce && { ssr: { nonce } }),
        Wrap: ({ children }: { children: ReactNode }) => (
            <GlobalErrorBoundaryProvider>
                <I18nProvider i18n={i18n}>
                    <AnalyticsProvider>{children}</AnalyticsProvider>
                </I18nProvider>
            </GlobalErrorBoundaryProvider>
        ),
    });

    if (globalThis.document !== undefined) {
        watchComposerAutofocus(router.history);
    }

    setupRouterSsrQueryIntegration({
        queryClient,
        router,
    });

    // `getRouter`'s declared return type is deliberately the widened `createTanstackRouter`
    // return: `Register` above is defined as `ReturnType<typeof getRouter>`, so annotating the
    // concrete router type here would be circular. Passing `router` un-erased still lets
    // `ValidateRouter` check that the context carries `i18n` (a plain `as any` skipped that).
    return routerWithLingui<typeof router>(router, i18n) as unknown as ReturnType<typeof createTanstackRouter>;
};
