/**
 * What stands outside the consent code (`consent-island.tsx`, loaded after the page) and needs it: a request to open the dialog,
 * and whether the code has arrived. Imported by eagerly loaded code, so it takes nothing from `@c15t/*`.
 */
import { create } from "zustand";

import { createRequestChannel } from "@/features/chat/core/stores/request-channel-store";

/** "Open the consent dialog". A request made before the consent code has arrived is taken when it does. */
export const consentDialogRequests = createRequestChannel<true>();

export const useConsentCodeStatus = create<{ status: "failed" | "loading" | "ready" }>()(() => {
    return { status: "loading" };
});
