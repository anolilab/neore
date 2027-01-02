/**
 * What stands outside the consent code (`consent-island.tsx`, loaded after the page) and needs it: a request to open the dialog,
 * and whether the code has arrived. Imported by eagerly loaded code, so it takes nothing from `@c15t/*`.
 */
import { create } from "zustand";

import { createRequestChannel } from "@/lib/request-channel";

/** "Open the consent dialog". A request made before the consent code has arrived, or before it has its policy, waits for both. */
export const consentDialogRequests = createRequestChannel<true>();

/** Whether the consent code has arrived; `failed` also when it has, but no dialog could be shown. */
export const useConsentCodeStatus = create<{ status: "failed" | "loading" | "ready" }>()(() => {
    return { status: "loading" };
});
