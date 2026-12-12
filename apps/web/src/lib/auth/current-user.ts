import { authClient } from "./client";

/**
 * The signed-in user's id as the auth client's session store holds it right now, read outside React. A component's own copy stops
 * updating once it unmounts, so work that outlives a component (a host start, a task being saved) compares against this.
 */
export const currentUserId = (): string | undefined => authClient.$store.atoms["session"]?.get()?.data?.user?.id;
