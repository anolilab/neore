"use client";

import { usePendingAnswerSender } from "../hooks/use-pending-answer-sender";

/** Renders nothing: it only keeps the sender of the sidebar's waiting answers registered (`usePendingAnswerSender`). */
const PendingAnswerSender = () => {
    usePendingAnswerSender();

    return null;
};

export default PendingAnswerSender;
