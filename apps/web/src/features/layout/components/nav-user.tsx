"use client";

import { useLingui } from "@lingui/react/macro";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
} from "@neore/ui/components/responsive-dropdown-menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@neore/ui/components/sidebar";
import {
    CaretUpDownIcon,
    ChatCircleTextIcon,
    CheckIcon,
    GlobeIcon,
    PlusCircleIcon,
    SignInIcon,
    SignOutIcon,
    SparkleIcon,
    UserIcon,
} from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { Fragment, lazy, Suspense, useCallback, useMemo, useState } from "react";

import UserView from "@/features/auth/components/user-view";
import { useListDeviceSessions } from "@/features/auth/hooks/device-session-management";
import { useSession } from "@/features/auth/hooks/session-user-management";
import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { SIGNED_OUT_PATH } from "@/features/auth/lib/auth-view-paths";
import { clearLastAccountHint } from "@/features/auth/lib/last-account-hint";
import { getLocalizedError } from "@/features/auth/lib/utilities";
import useCheckout from "@/features/billing/hooks/use-checkout";
import { clearPromptQueues } from "@/features/chat/core/stores/prompt-queue-session";
import { clearClones } from "@/features/chat/host/host-clone-memory";
import { dropStoredDrafts } from "@/features/chat/split/composer-drafts";
import { clearThreadListCache, releaseThreadListWrites } from "@/features/chat/thread-list/lib/thread-list-cache";
import { useHidesPersonalInfo } from "@/features/hiding/lib/use-hides-personal-info";
import { useSetAppLanguage } from "@/features/layout/hooks/use-set-app-language";
import { useReleasePushOnSignOut } from "@/features/notifications/hooks/use-release-push-on-sign-out";
import { dropTaskHandOff } from "@/features/tasks/lib/task-hand-off";
import updateLocale, { isSupportedLocale } from "@/functions/update-locale";
import { resetAnalyticsIdentity } from "@/lib/analytics";
import type { AuthClient } from "@/lib/auth/client";
import { DEFAULT_LOCALE, deLocalizeUrl, dynamicActivate, locales as appLocales, shouldIgnorePath } from "@/lib/intl/client";
import { setNativeBadge } from "@/lib/native/bridge";

// Loaded on first open: the dialog pulls in the uploader and the image downscaler.
const SendFeedbackDialog = lazy(() => import("@/features/feedback/components/send-feedback-dialog"));

const LOCALE_DISPLAY_NAMES: Record<string, string> = {
    de: "Deutsch",
    en: "English",
    es: "Español",
    fr: "Français",
    it: "Italiano",
    ja: "日本語",
    pl: "Polski",
    pt: "Português",
    zh: "中文",
};

// Static — no closure variables, safe to hoist outside the component.
const DROPDOWN_CONTENT_PROPS = {
    align: "end" as const,
    className: "w-[--radix-dropdown-menu-trigger-width] min-w-56 rounded-lg",
    side: "right" as const,
    sideOffset: 4,
};

export interface NavUserProperties {
    className?: string;
    disableDefaultLinks?: boolean;
    size?: "default" | "sm" | "lg" | "icon";

    /**
     * Custom trigger element. When provided, renders a bare DropdownMenu without the
     *  SidebarMenu wrapper — use this outside of a Sidebar context (e.g. AppSidebarMinimal).
     */
    trigger?: React.ReactElement;
}

/**
 * The other-accounts section of the menu.
 *
 * Its own component so `useListDeviceSessions()` is called unconditionally: in
 * `NavUser` it sat behind `if (multiSession)`, which changes the hook order
 * between renders.
 */
const DeviceSessionItems: FC<{
    authClient: AuthClient;
    currentUserId: string;
    isPending: boolean;
    onSwitchAccount: (sessionToken: string) => void;
}> = ({ authClient, currentUserId, isPending, onSwitchAccount }) => {
    const { data: deviceSessions, isPending: deviceSessionsPending } = useListDeviceSessions(authClient);

    return (
        <>
            {!deviceSessions && deviceSessionsPending && (
                <>
                    <DropdownMenuItem disabled>
                        <UserView isPending={isPending} />
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                </>
            )}
            {deviceSessions?.flatMap(({ session, user: sessionUser }) =>
                sessionUser.id === currentUserId
                    ? []
                    : [
                          <Fragment key={session.id}>
                              <DropdownMenuItem onClick={() => onSwitchAccount(session.token)}>
                                  <UserView user={sessionUser} />
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                          </Fragment>,
                      ],
            )}
        </>
    );
};

const NavUser: FC<NavUserProperties> = ({ trigger }) => {
    const { i18n, t } = useLingui();
    const hidesPersonalInfo = useHidesPersonalInfo();
    const { isAnonymous } = useIsAnonymous();

    const {
        authClient,
        basePath = "/auth",
        multiSession = false,
        mutators: { setActiveSession },
        onSessionChange,
        toast,
        viewPaths = {
            SIGN_IN: "sign-in",
            SIGN_OUT: "sign-out",
            SIGN_UP: "sign-up",
        },
    } = useAuth();

    const { data: sessionData, isPending: sessionPending } = useSession(authClient);
    const user = sessionData?.user;
    const isSignedIn = user !== undefined && !isAnonymous;
    const { mutate: setAppLanguage } = useSetAppLanguage();
    const releasePush = useReleasePushOnSignOut();
    const { isPending: checkoutPending, startCheckout } = useCheckout();
    const [activeSessionPending, setActiveSessionPending] = useState(false);
    const [feedbackOpen, setFeedbackOpen] = useState(false);
    // Mounted from the first open on, so a close keeps the draft (text, kind, images) for the next open.
    const [feedbackMounted, setFeedbackMounted] = useState(false);

    const isPending = sessionPending || activeSessionPending;

    const openFeedback = () => {
        setFeedbackMounted(true);
        setFeedbackOpen(true);
    };

    const switchAccount = useCallback(
        async (sessionToken: string) => {
            setActiveSessionPending(true);

            try {
                await setActiveSession({ sessionToken });
                void onSessionChange?.();
            } catch (error) {
                toast({
                    message: getLocalizedError({ error, t }),
                    variant: "error",
                });
                setActiveSessionPending(false);
            }
        },
        [setActiveSession, onSessionChange, toast, t],
    );

    // Clearing the pending flag is derived from the session data changing, so it is
    // adjusted during render rather than in an effect.
    const [previousSession, setPreviousSession] = useState<{ multiSession: boolean; sessionData: typeof sessionData }>();

    if (!previousSession || sessionData !== previousSession.sessionData || multiSession !== previousSession.multiSession) {
        setPreviousSession({ multiSession, sessionData });

        if (multiSession) {
            setActiveSessionPending(false);
        }
    }

    const handleLocaleChange = useCallback(
        async (locale: string) => {
            // Instantly swap translations in-place — no page reload
            await dynamicActivate(i18n, locale);

            // Persist choice to cookie in the background. `locale` arrives as a plain
            // string (keys of the `locales` record), so it is narrowed against the same
            // list the server fn validates with — an unsupported value would be rejected
            // there anyway, so skipping the round-trip is the correct behaviour.
            if (isSupportedLocale(locale)) {
                void updateLocale({ data: locale });

                // Also the language of the mails they did not ask for, once signed in with an account.
                if (isSignedIn) {
                    setAppLanguage({ language: locale });
                }
            }

            // Reflect the locale in the URL (e.g. /de/...) without a reload.
            // Skip for paths that don't use locale prefixes (chat, workflow, dashboard, api)
            // and for shared URLs — those should never have their path modified.
            const currentUrl = new URL(globalThis.location.href);
            const delocalized = deLocalizeUrl({ url: currentUrl });
            const currentPath = delocalized ? delocalized.pathname : currentUrl.pathname;

            if (shouldIgnorePath(currentPath)) {
                return;
            }

            const localizedBasePath = currentPath === "/" ? "" : currentPath;
            const newPath = locale === DEFAULT_LOCALE ? currentPath + currentUrl.search : `/${locale}${localizedBasePath}${currentUrl.search}`;

            globalThis.history.replaceState(null, "", newPath);
        },
        [i18n, isSignedIn, setAppLanguage],
    );

    const currentLocale = i18n.locale ?? DEFAULT_LOCALE;

    const languageSubmenu = useMemo(
        () => (
            <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                    <GlobeIcon />
                    {LOCALE_DISPLAY_NAMES[currentLocale] ?? currentLocale.toUpperCase()}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                    {Object.keys(appLocales).map((locale) => (
                        <DropdownMenuItem
                            key={locale}
                            onClick={() => {
                                void handleLocaleChange(locale);
                            }}
                        >
                            {LOCALE_DISPLAY_NAMES[locale] ?? locale}
                            {currentLocale === locale ? <CheckIcon className="ml-auto" /> : null}
                        </DropdownMenuItem>
                    ))}
                </DropdownMenuSubContent>
            </DropdownMenuSub>
        ),
        [currentLocale, handleLocaleChange],
    );

    const menuContent = isAnonymous ? (
        <DropdownMenuContent {...DROPDOWN_CONTENT_PROPS}>
            {languageSubmenu}
            <DropdownMenuSeparator />
            {/* The responsive `DropdownMenuItem` renders a plain <button> on mobile and has
                no Base UI `render` prop, so navigation goes through a wrapping <Link> — the
                same shape as the "Add Account" item below. */}
            <Link to="/auth/sign-in">
                <DropdownMenuItem>
                    <SignInIcon />
                    {t`Sign in`}
                </DropdownMenuItem>
            </Link>
        </DropdownMenuContent>
    ) : (
        <DropdownMenuContent {...DROPDOWN_CONTENT_PROPS}>
            <DropdownMenuGroup>
                <DropdownMenuLabel className="p-0 font-normal">
                    <UserView isPending={isPending} user={user} />
                </DropdownMenuLabel>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
                <DropdownMenuItem
                    disabled={checkoutPending}
                    onClick={() => {
                        void startCheckout("pro");
                    }}
                >
                    <SparkleIcon />
                    {t`Upgrade to Pro`}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={openFeedback}>
                    <ChatCircleTextIcon />
                    {t`Send feedback`}
                </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            {user && multiSession ? (
                <>
                    <DeviceSessionItems authClient={authClient} currentUserId={user.id} isPending={isPending} onSwitchAccount={switchAccount} />
                    <Link from="/dashboard" to={`${basePath}/${viewPaths.SIGN_IN}`}>
                        <DropdownMenuItem>
                            <PlusCircleIcon />
                            {t`Add account`}
                        </DropdownMenuItem>
                    </Link>
                    <DropdownMenuSeparator />
                </>
            ) : null}
            {languageSubmenu}
            <DropdownMenuSeparator />
            <DropdownMenuItem
                onClick={async () => {
                    // Before the request, and it holds writes until the page reloads or the next sign-in: the sidebar stays mounted meanwhile.
                    clearThreadListCache();
                    // Read before the session ends; when it cannot tell whose drafts they are, every account's go.
                    const departing = user?.id;

                    // Push first, while the session still authenticates the server call.
                    await releasePush();
                    await authClient.signOut({
                        fetchOptions: {
                            onResponse: () => {
                                // Settled either way: drop anything a push stored while the request ran.
                                clearThreadListCache();
                            },
                            onError: () => {
                                // The session is still active, so its list may be saved again.
                                releaseThreadListWrites();
                                // The session may still be active, so keep the identity and say so.
                                toast({
                                    message: t`Sign-out failed. Please try again.`,
                                    variant: "error",
                                });
                            },
                            onSuccess: async () => {
                                // Only once the session ended (a failed sign-out keeps them and their saving), and before the reload,
                                // which comes before the handler that drops them would run.
                                clearLastAccountHint();
                                clearPromptQueues(departing);
                                clearClones();
                                dropStoredDrafts(departing);
                                dropTaskHandOff();
                                resetAnalyticsIdentity();
                                // Only after the session ends: a failed sign-out keeps the badge.
                                await setNativeBadge(0);
                                // A full load, as a reload was: it drops every client cache of the old session.
                                globalThis.location.replace(SIGNED_OUT_PATH);
                            },
                        },
                    });
                }}
            >
                <SignOutIcon />
                {t`Log out`}
            </DropdownMenuItem>
        </DropdownMenuContent>
    );

    // When a custom trigger is provided, render without SidebarMenu context
    if (trigger) {
        return (
            <>
                <DropdownMenu>
                    <DropdownMenuTrigger render={trigger} />
                    {menuContent}
                </DropdownMenu>
                {feedbackMounted ? (
                    <Suspense fallback={null}>
                        <SendFeedbackDialog key={user?.id} onOpenChange={setFeedbackOpen} open={feedbackOpen} />
                    </Suspense>
                ) : null}
            </>
        );
    }

    return (
        <SidebarMenu>
            <SidebarMenuItem>
                <DropdownMenu>
                    <DropdownMenuTrigger
                        className="text-brand-black dark:text-brand-white"
                        render={
                            isAnonymous ? (
                                <SidebarMenuButton className="web:hover:bg-sidebar-accent data-[popup-open]:bg-sidebar-accent" name="login" size="lg">
                                    <UserIcon className="size-5 shrink-0" />
                                    <div className="grid flex-1 text-left text-sm leading-tight">
                                        <span className="truncate font-medium">{t`Guest`}</span>
                                    </div>
                                    <CaretUpDownIcon className="text-brand-black/60 dark:text-brand-white/50 ml-auto size-4" />
                                </SidebarMenuButton>
                            ) : (
                                <SidebarMenuButton className="web:hover:bg-sidebar-accent data-[popup-open]:bg-sidebar-accent" name="login" size="lg">
                                    <div className="grid flex-1 text-left text-sm leading-tight">
                                        <span className="truncate font-medium">{hidesPersonalInfo ? t`User` : user?.name || t`User`}</span>
                                        <span className="text-brand-black/60 dark:text-brand-white/60 truncate text-xs">
                                            {hidesPersonalInfo ? "" : user?.email}
                                        </span>
                                    </div>
                                    <CaretUpDownIcon className="text-brand-black/60 dark:text-brand-white/50 ml-auto size-4" />
                                </SidebarMenuButton>
                            )
                        }
                    />
                    {menuContent}
                </DropdownMenu>
                {feedbackMounted ? (
                    <Suspense fallback={null}>
                        <SendFeedbackDialog key={user?.id} onOpenChange={setFeedbackOpen} open={feedbackOpen} />
                    </Suspense>
                ) : null}
            </SidebarMenuItem>
        </SidebarMenu>
    );
};

export default NavUser;
