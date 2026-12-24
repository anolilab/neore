import useIsHydrated from "@neore/ui/hooks/use-hydrated";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";

/** Who is looking. The server renders the signed-out page; the session is known after hydration. */
const useLandingSession = (): { isSignedIn: boolean; showLogin: boolean } => {
    const { isAnonymous, isSessionUnknown, user } = useIsAnonymous();
    const isHydrated = useIsHydrated();
    const isSignedIn = isHydrated && !!user && !isAnonymous;

    return { isSignedIn, showLogin: !isSignedIn && !isSessionUnknown };
};

export default useLandingSession;
