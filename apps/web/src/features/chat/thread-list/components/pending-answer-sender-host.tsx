"use client";

import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useLunoraAuth } from "@/lib/lunora/crpc";
import { lazyShellChunk } from "@/lib/native/shell-chunk";

// Off the first load: the sender is needed only once someone has answered from the sidebar, which comes after the page has painted.
const PendingAnswerSender = lazyShellChunk(async () => await import("./pending-answer-sender"));

/**
 * Keeps the sender of the answers given from the sidebar mounted for the whole app, not for one layout: an answer waits a few seconds
 * and is sent wherever the person has gone meanwhile (a page outside the chat, a settings modal). Signed-in sessions only.
 */
const PendingAnswerSenderHost = () => {
    const { isAuthenticated } = useLunoraAuth();
    const afterFirstPaint = useAfterFirstPaint();

    return isAuthenticated && afterFirstPaint ? <PendingAnswerSender /> : null;
};

export default PendingAnswerSenderHost;
