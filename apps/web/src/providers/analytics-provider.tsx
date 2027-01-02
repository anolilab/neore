import { useRouter } from "@tanstack/react-router";
import type { CaptureResult, PostHog, PostHogConfig, PostHogInterface } from "posthog-js";
import type { FC, PropsWithChildren } from "react";
import { useEffect, useLayoutEffect, useState } from "react";

import { reportFirstNativeLaunch } from "@/lib/analytics/first-native-launch";
import { getMeasurementConsent, whenMeasurementConsentSettled } from "@/lib/analytics/measurement-consent";
import {
    discardPendingCaptures,
    getPostHog,
    getStartedPostHog,
    loadPostHog,
    markPostHogRetrying,
    markPostHogUnavailable,
    PostHogClientContext,
    recordLandingPageview,
    setBootstrapFlags,
    setIdentityExpected,
    setStoredStateOutOfReach,
    startPostHog,
} from "@/lib/analytics/posthog-client";
import { redactPromptFromEvent } from "@/lib/analytics/redact-prompt";
import { dropWhenTelemetryIsOff } from "@/lib/analytics/telemetry-policy";
import { isBearerPage } from "@/lib/snapshot-link";

/** Opts the client in or out. Also used by `PostHogConsentSync`, in the consent code that loads after the page. */
export const applyMeasurementConsent = (posthog: PostHogInterface, granted: boolean): void => {
    if (granted) {
        posthog.opt_in_capturing();

        // A launch that happened before consent is reported now; its stored flag keeps it from repeating. Before
        // PostHog has started, `startPostHog` reports it, after any reset and the identity.
        if (getStartedPostHog()) {
            reportFirstNativeLaunch();
        }
    } else {
        posthog.opt_out_capturing();
    }
};

/** PostHog's options that do not depend on the session. */
export const POSTHOG_OPTIONS = {
    // Nothing is sent for a member whose organization turned telemetry off (`lib/analytics/telemetry-policy.ts`). A prompt link's text,
    // and every address's fragment, never leave the browser in an event (`lib/analytics/redact-prompt.ts`).
    before_send: (event: CaptureResult | null) => redactPromptFromEvent(dropWhenTelemetryIsOff(event)),
    // `$pageleave` would otherwise follow `capture_pageview` off ('if_capture_pageview').
    capture_pageleave: true,
    // `init` runs once the chunk has loaded, maybe on another page by then: the landing page is recorded at mount and
    // sent as the first `$pageview` instead (`recordLandingPageview`). `true` never captured later SPA navigations either.
    capture_pageview: false,
    // PostHog will not set any cookies until the user has given consent
    cookieless_mode: "on_reject",
    // A guest link carries its bearer token in the fragment (`/guest#<token>`): PostHog keeps no address's fragment, not in
    // the cookie or storage it writes (`$initial_person_info`, session properties) nor in an event. `before_send` stays the backstop.
    disable_capture_url_hashes: true,
    // Console logs and metrics never pass the main `before_send`; the project's remote settings can switch log capture on.
    logs: { beforeSend: (record) => dropWhenTelemetryIsOff(record) },
    metrics: { beforeSend: (metric) => dropWhenTelemetryIsOff(metric) },
    person_profiles: "always",
} as const satisfies Partial<PostHogConfig>;

/**
 * What PostHog switches off on a page that holds a bearer address, at start-up and at runtime alike: the session recording (a recording
 * holds the page's text, which is the shared chat) and every extension PostHog loads lazily that can read or act on the page. The remote
 * settings turn these on for the project; each of these answers them first (`surveys.js`, `dead-clicks-autocapture.js`,
 * `web-vitals-with-attribution.js` and the heatmap and exception observers were still requested on a snapshot link with only the
 * recording off). `disable_external_dependency_loading` is the catch-all: PostHog fetches no further script of its own at all, so an
 * extension a later version adds is kept out too. Every value is restrictive; none touches persistence, so the table is safe to apply to a
 * running client (`PostHogBearerPageGuard`).
 */
export const BEARER_PAGE_EXTENSION_OPTIONS = {
    capture_dead_clicks: false,
    capture_exceptions: false,
    capture_heatmaps: false,
    capture_performance: false,
    disable_conversations: true,
    disable_external_dependency_loading: true,
    disable_product_tours: true,
    disable_session_recording: true,
    disable_surveys: true,
    disable_web_experiments: true,
    // Deprecated for `capture_heatmaps`, but a version that reads only this one must find it off too.
    enable_heatmaps: false,
} as const satisfies Partial<PostHogConfig>;

/** The start-up options PostHog takes for a page that holds a bearer address: the table above, and nothing of the page written or saved. */
const BEARER_PAGE_OPTIONS = {
    ...BEARER_PAGE_EXTENSION_OPTIONS,
    persistence: "memory",
    save_campaign_params: false,
    save_referrer: false,
} as const satisfies Partial<PostHogConfig>;

/** Where PostHog keeps its consent on a page that could not read the visitor's choice. Emptied before each such start. */
const UNREAD_CONSENT_KEY = "neore:posthog-consent-unread";

/**
 * For a page whose stored choice cannot be read (the consent code did not load): PostHog starts as for a visitor who has not agreed,
 * cookieless and with its flags, and reads and writes nothing of what it keeps for this visitor. Its own stored consent and identity may
 * be an earlier yes, which is neither acted on nor overwritten: consent under a key of its own, refused by default, the rest in memory.
 * Should the consent code still arrive on this page, its answer applies to that state, and the next page load reads PostHog's own again.
 */
const UNREAD_CHOICE_OPTIONS = {
    consent_persistence_name: UNREAD_CONSENT_KEY,
    opt_out_capturing_by_default: true,
    persistence: "memory",
} as const satisfies Partial<PostHogConfig>;

const unreadChoiceOptions = (): Partial<PostHogConfig> => {
    const isUnread = getMeasurementConsent() === undefined;

    setStoredStateOutOfReach(isUnread);

    if (!isUnread) {
        return {};
    }

    try {
        globalThis.localStorage.removeItem(UNREAD_CONSENT_KEY);
    } catch {
        // Storage blocked: nothing was kept there either.
    }

    return UNREAD_CHOICE_OPTIONS;
};

/** What `posthogOptionsForPath` returns: the start-up options for a bearer page, or none. */
type BearerPageOptions = typeof BEARER_PAGE_OPTIONS | Record<never, never>;

/**
 * The options PostHog starts with on the page at `pathname`, beyond the app's own (`POSTHOG_OPTIONS`). `before_send` redacts every
 * event, but PostHog also holds the page address and the referrer outside its reach, with no option to name a path: it writes them into
 * its cookie and storage (`$initial_person_info`, the session's properties) when a person or a session starts, and sends them in the
 * person properties of its feature-flag request, which `identify` and `group` trigger for a signed-in viewer.
 *
 * A page whose `redirectTo` names a snapshot link (`/auth/sign-in?redirectTo=%2Fsnapshot%2F<token>`) holds the token in its own address and
 * is treated the same. On a snapshot link PostHog keeps what it holds in memory, so nothing of the token is written anywhere, and does not save the referrer
 * or the campaign parameters at all: it records the first page address only when one of those is on, so with both off no `$initial_*`
 * address exists to be sent. The cost is first-touch attribution for a page load that starts on a snapshot link. A link reached by
 * navigating inside the app lands in a session that has started already. Nor is the page recorded, whatever PostHog's remote settings
 * say: a recording holds the page's text, which is the shared chat.
 */
export const posthogOptionsForPath = (pathname: string, search = ""): BearerPageOptions => (isBearerPage(pathname, search) ? BEARER_PAGE_OPTIONS : {});

type ExtensionOptionKey = keyof typeof BEARER_PAGE_EXTENSION_OPTIONS;

/** What the guard replaced while a bearer page is open, each key with the value the client held (`undefined`: it was not set). */
const heldByBearerGuard = new Map<ExtensionOptionKey, unknown>();

type ExtensionValues = Partial<Record<ExtensionOptionKey, unknown>>;

/** Puts every option of the table on the live client that does not hold it yet, remembering what it held. */
const applyBearerTable = (posthog: PostHogInterface): void => {
    const { config } = posthog;
    const changes: ExtensionValues = {};

    for (const key of Object.keys(BEARER_PAGE_EXTENSION_OPTIONS) as ExtensionOptionKey[]) {
        const wanted = BEARER_PAGE_EXTENSION_OPTIONS[key];

        if (config[key] === wanted) {
            continue;
        }

        if (!heldByBearerGuard.has(key)) {
            heldByBearerGuard.set(key, config[key]);
        }

        changes[key] = wanted;
    }

    if (Object.keys(changes).length > 0) {
        posthog.set_config(changes as Partial<PostHogConfig>);
    }
};

/** Puts back what `applyBearerTable` replaced, and nothing else. */
const restoreBearerTable = (posthog: PostHogInterface): void => {
    const { config } = posthog;
    const restored: ExtensionValues = {};

    for (const [key, value] of heldByBearerGuard) {
        if (value === undefined) {
            // `set_config` skips an undefined value, so a key that was not set is taken off the config itself (its remote setting rules again).
            Reflect.deleteProperty(config, key);
        } else {
            restored[key] = value;
        }
    }

    heldByBearerGuard.clear();
    // Also with nothing to restore: every extension reads its option again, so a recording the project's settings allow starts again.
    posthog.set_config(restored as Partial<PostHogConfig>);
};

/**
 * Stops a running web-vitals observer, for good. `set_config` does not reach it: the extension reads `capture_performance` only when it
 * starts (`startIfEnabled`), never while it runs, so a metric already observed keeps being buffered and sent. The extension's own
 * `dispose()` (a public method of `WebVitalsAutocapture`, which posthog-js's `shutdown` calls too) clears the buffer and its flush timer,
 * removes its `visibilitychange` and `pagehide` listeners and makes later metrics no-ops. It cannot be undone, and starting a fresh
 * observer after the bearer page would be no better: the `web-vitals` observers are `buffered`, so a new one reports the layout shifts and
 * interactions (with their target selectors) recorded on the bearer page. Web vitals therefore stay off for the rest of the document;
 * a page load starts them again.
 */
const stopWebVitals = (posthog: PostHogInterface): void => {
    (posthog as { webVitalsAutocapture?: { dispose?: () => void } }).webVitalsAutocapture?.dispose?.();
};

/**
 * A move inside the app onto a bearer page, or off one. PostHog is running with the page's normal options when the router moves to a
 * bearer page, so the table is applied to the live client at once. `set_config` re-reads the options of the recorder, dead-click,
 * heatmap, exception and survey extensions, so a running recording stops and none starts; it does not reach an observer already
 * running for web vitals, which `stopWebVitals` stops and which stays stopped when the location leaves bearer pages. Only a key that
 * differs is replaced, and only what the guard replaced is put back when the location leaves bearer pages, so it never turns on anything it
 * did not turn off: a page load that STARTED on a bearer page already holds the table from `posthogOptionsForPath` and stays as start-up
 * made it. The address is read by `isBearerPage`, as everywhere. Putting the options back re-reads them too, and a recorder that starts
 * takes a snapshot of the page as it is: callers lift only once the new page is rendered (`PostHogBearerPageGuard`).
 */
export const guardBearerPage = (posthog: PostHogInterface | undefined, pathname: string, search: string): void => {
    if (!posthog?.__loaded) {
        return;
    }

    if (isBearerPage(pathname, search)) {
        applyBearerTable(posthog);
        stopWebVitals(posthog);
    } else if (heldByBearerGuard.size > 0) {
        restoreBearerTable(posthog);
    }
};

/**
 * Applies `guardBearerPage` to every move of the router: tightens before the navigation loads anything (`onBeforeNavigate`; `onResolved`
 * would run after the snapshot's DOM exists, by which time a running recording has buffered the chat's text) and loosens only once the
 * new page is rendered (`onRendered`, which the router emits after the new matches are committed): at `onBeforeNavigate` the snapshot is
 * still on screen, and a recorder started then would take a full snapshot of it.
 */
export const PostHogBearerPageGuard: FC = () => {
    const router = useRouter();

    useEffect(() => {
        const stopBefore = router.subscribe("onBeforeNavigate", ({ toLocation }) => {
            if (isBearerPage(toLocation.pathname, toLocation.searchStr)) {
                guardBearerPage(getPostHog(), toLocation.pathname, toLocation.searchStr);
            }
        });
        const stopRendered = router.subscribe("onRendered", ({ toLocation }) => {
            guardBearerPage(getPostHog(), toLocation.pathname, toLocation.searchStr);
        });

        return () => {
            stopBefore();
            stopRendered();
        };
    }, [router]);

    return null;
};

/**
 * Real-user load timing (`lib/analytics/load-timing/report-load-timing.ts`). Its code and `web-vitals` load when this
 * provider mounts, alongside PostHog's chunk, so they stay out of the first-load bundle and are ready by the time PostHog
 * is; the browser buffers the entries it reads, and `trackEvent` queues the event until PostHog has started.
 */
const loadTiming = { requested: false };

interface PageSeen {
    exited: boolean;
    firstHiddenAt?: number;
    hasBeenVisible: boolean;
}

const startReporter = (reportLoadTiming: (seen: PageSeen) => void, seen: PageSeen): void => {
    try {
        reportLoadTiming(seen);
    } catch (error: unknown) {
        // eslint-disable-next-line no-console -- the only trace of why this page sends no load timing
        console.warn("[PostHog] Load timing did not start:", error);
    }
};

const startLoadTiming = (): void => {
    if (loadTiming.requested) {
        return;
    }

    loadTiming.requested = true;

    // What happens while the chunk loads: a page left is still reported, if the document lives long enough for it to
    // arrive, and one shown and then hidden is not taken for a background tab (Safari and Firefox keep no record of it).
    const visibleAtMount = document.visibilityState === "visible";
    const seen: PageSeen = { exited: false, firstHiddenAt: visibleAtMount ? undefined : 0, hasBeenVisible: visibleAtMount };
    const onExit = (): void => {
        seen.exited = true;
    };
    const onVisibility = (): void => {
        if (document.visibilityState === "visible") {
            seen.hasBeenVisible = true;
        } else {
            seen.firstHiddenAt ??= performance.now();
        }
    };
    const stopWatching = (): void => {
        globalThis.removeEventListener("pagehide", onExit);
        document.removeEventListener("visibilitychange", onVisibility);
    };

    globalThis.addEventListener("pagehide", onExit);
    document.addEventListener("visibilitychange", onVisibility);

    void import("@/lib/analytics/load-timing/report-load-timing")
        .then(({ reportLoadTiming }) => {
            stopWatching();
            startReporter(reportLoadTiming, seen);

            return undefined;
        })
        // Only the import can reject here: `startReporter` handles the reporter's own failure. A chunk that fails to load
        // (offline, a deploy in between) only costs this page's timings.
        .catch(stopWatching);
};

/** PostHog's `loaded` callback: applies the consent state that arrived before `posthog.init` finished. */
export const onPostHogLoaded = (ph: PostHogInterface): void => {
    if (import.meta.env.DEV) {
        // In development, opt in for debugging
        ph.opt_in_capturing();
        ph.debug();
    }

    const measurement = getMeasurementConsent();

    if (measurement !== undefined) {
        applyMeasurementConsent(ph, measurement);
    }
};

/** How long a failed analytics start waits before its one retry while the window is online. */
export const START_RETRY_DELAY_MS = 5000;

const AnalyticsProvider: FC<PropsWithChildren> = ({ children }) => {
    // Provided once initialised; until then (and while its chunk cannot load) the app runs without analytics.
    const [client, setClient] = useState<PostHog | undefined>(undefined);

    // The landing page view is recorded after commit (a render React abandons claims nothing), in a layout effect: every
    // layout effect runs before any passive one, so it still comes before what a descendant's mount effect queues.
    useLayoutEffect(() => {
        recordLandingPageview();
    }, []);

    useEffect(() => {
        if (import.meta.env.DEV || !globalThis || !import.meta.env.VITE_POSTHOG_API_KEY || !import.meta.env.VITE_POSTHOG_HOST) {
            discardPendingCaptures();

            return undefined;
        }

        // Get bootstrapped data from meta tag (injected by server)
        let flagData: Record<string, boolean | string> | undefined;
        let distinctId: string | undefined;

        if (globalThis.document) {
            const metaTag = document.querySelector('meta[name="posthog-data"]');

            if (metaTag) {
                try {
                    const data = JSON.parse(metaTag.getAttribute("content") ?? "{}") as {
                        distinctId?: string;
                        flags?: Record<string, boolean | string>;
                    };

                    distinctId = data.distinctId;
                    flagData = data.flags;
                } catch {
                    // Silently fail if parsing fails
                }
            }
        }

        setBootstrapFlags(flagData);
        startLoadTiming();

        let isCancelled = false;

        setIdentityExpected(true);

        // The page's options are read now, with the page it is: the chunk below can take a while, and a viewer who leaves a snapshot link
        // (or a sign-in page that returns to one) meanwhile would otherwise start PostHog on the next page with the defaults, saving the
        // referrer and campaign parameters of a page load that began on the link, which is what these options exist to keep out.
        const pageOptions = posthogOptionsForPath(globalThis.location.pathname, globalThis.location.search);

        // Initialize PostHog with cookieless mode for GDPR compliance
        // PostHog will operate in cookieless mode until consent is granted
        const start = async (): Promise<void> => {
            // Not before the visitor's choice is known: PostHog acts on its own stored consent from `init` on, and sends
            // what was queued. The consent code loads beside this chunk (`lib/consent/consent-host.tsx`).
            const [posthog] = await Promise.all([loadPostHog(), whenMeasurementConsentSettled()]);
            // A remount (or React's second effect run) finds the singleton already initialised.
            const isFirstInit = !posthog.__loaded;

            if (isFirstInit) {
                posthog.init(import.meta.env.VITE_POSTHOG_API_KEY, {
                    api_host: import.meta.env.VITE_POSTHOG_HOST,
                    // Bootstrap feature flags from server-side rendering
                    bootstrap:
                        distinctId && flagData
                            ? {
                                  distinctID: distinctId,
                                  featureFlags: flagData,
                                  isIdentifiedID: false,
                              }
                            : undefined,
                    ...POSTHOG_OPTIONS,
                    ...unreadChoiceOptions(),
                    ...pageOptions,
                    // And read again now, for the other direction: a viewer who reached a snapshot link while the chunk loaded. Every option
                    // either read returns is restrictive, so spreading both lets whichever page held a bearer address win.
                    ...posthogOptionsForPath(globalThis.location.pathname, globalThis.location.search),
                    loaded: onPostHogLoaded,
                });
            }

            // Flags are read from the client as soon as `init` ran; captures wait for `startPostHog`.
            // An unmount cancels only the provided client, not the startup: the global error boundary unmounts this
            // provider when it shows its fallback, and the crash it caught is queued for PostHog.
            if (!isCancelled) {
                setClient(posthog);
            }

            // Reset after a sign-out, then the session's identity, then the queued captures and the first launch
            // report; see `startPostHog`. Runs once per page.
            startPostHog(posthog, reportFirstNativeLaunch);
        };

        // A start that failed (the chunk's retries exhausted, or `init` threw) is tried once more after
        // `START_RETRY_DELAY_MS` when the window is online, and again whenever it comes back online.
        let backoffRetriesLeft = 1;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        let isWaitingForOnline = false;

        const attempt = (): void => {
            // Back online after the start failed for good: the flags may come after all, so what reads them waits again.
            if (isWaitingForOnline) {
                isWaitingForOnline = false;
                markPostHogRetrying();
            }

            start().catch((error: unknown) => {
                // eslint-disable-next-line no-console -- the only trace of why analytics did not start
                console.warn("[PostHog] Analytics did not start:", error);

                // An unmounted provider still retries: the global boundary unmounts it when it shows its fallback, and
                // the crash it caught waits in the queue for this start. Retries end once PostHog starts.
                if (globalThis.navigator.onLine && backoffRetriesLeft > 0) {
                    backoffRetriesLeft -= 1;
                    retryTimer = setTimeout(attempt, START_RETRY_DELAY_MS);

                    return;
                }

                // Nothing waits for flags that may never come; a start once back online still provides them.
                markPostHogUnavailable();
                isWaitingForOnline = true;
                globalThis.addEventListener("online", attempt, { once: true });
            });
        };

        attempt();

        return () => {
            isCancelled = true;
            // The session that would publish the identity unmounts with this tree.
            setIdentityExpected(false);

            // Started, or never going to (no retry left): nothing queued waits on this provider's retries any more.
            if (getStartedPostHog()) {
                clearTimeout(retryTimer);
                globalThis.removeEventListener("online", attempt);
            }
        };
    }, []);

    return <PostHogClientContext value={client}>{children}</PostHogClientContext>;
};

export default AnalyticsProvider;
