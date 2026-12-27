"use client";

import { useSyncExternalStore } from "react";

import { hasThisVisit, subscribeThisVisit } from "@/features/chat/core/stores/this-visit-queue";
import { useLunoraAuth } from "@/lib/lunora/crpc";
import { lazyShellChunk } from "@/lib/native/shell-chunk";

// Off the first load: the sender is needed only once a message has been queued in this visit, which is long after the page has painted.
const OffscreenQueueSender = lazyShellChunk(async () => await import("./offscreen-queue-sender"));

/**
 * Keeps the tab-wide sender of queued messages mounted for the whole app, not for one layout: a message queued behind a running reply
 * goes out when that reply ends wherever the person has gone meanwhile (another chat, a page outside the chat). Signed-in sessions
 * only, and only once something has been queued in this visit (`this-visit-queue.ts`).
 */
const OffscreenQueueSenderHost = () => {
    const { isAuthenticated } = useLunoraAuth();
    const hasQueuedThisVisit = useSyncExternalStore(subscribeThisVisit, hasThisVisit, () => false);

    return isAuthenticated && hasQueuedThisVisit ? <OffscreenQueueSender /> : null;
};

export default OffscreenQueueSenderHost;
