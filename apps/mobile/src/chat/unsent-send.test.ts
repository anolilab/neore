import { describe, expect, it } from "vitest";

import { ChatError } from "./chat-api";
import type { SendStage } from "./unsent-send";
import {
    failedSendAnnouncement,
    failedSendMessage,
    failedSendOutcome,
    FILES_GONE_MESSAGE,
    hasPromptPossiblySaved,
    MAY_HAVE_BEEN_SENT_NOTICE,
    replyCheckAnnouncement,
    shouldKeepClientMessageId,
    STILL_SENDING_MESSAGE,
    STOPPED_BEFORE_SENDING_MESSAGE,
    withoutUnsentRows,
} from "./unsent-send";

describe("a send the server never accepted", () => {
    it("drops only its own local rows", () => {
        const rows = [{ id: "saved" }, { id: "user-1" }, { id: "pending-1" }];

        expect(withoutUnsentRows(rows, ["user-1", "pending-1"])).toStrictEqual([{ id: "saved" }]);
    });
});

describe(failedSendOutcome, () => {
    // Every send the server did not answer with a started chat keeps its prompt as a returned prompt: none is retried later
    // by the app, and resending it under the same `clientMessageId` cannot save it twice.
    it.each<[string, SendStage, ReturnType<typeof failedSendOutcome>]>([
        ["a token or offline failure before the request", "before-request", "keep"],
        ["a refusal, a timeout, a dropped connection or a 5xx after the request went out", "requested", "keep"],
        ["a reply that failed after the start", "accepted", "accepted"],
    ])("%s", (_name, stage, expected) => {
        expect(failedSendOutcome(stage)).toBe(expected);
    });
});

describe(shouldKeepClientMessageId, () => {
    it("keeps the id of a kept prompt, so its resend is the same send", () => {
        expect(shouldKeepClientMessageId(new ChatError("The gateway did not answer in time."))).toBe(true);
        expect(shouldKeepClientMessageId(new TypeError("Network request failed"))).toBe(true);
        expect(shouldKeepClientMessageId(new ChatError("Rate limited", { isRefusal: true }))).toBe(true);
    });

    it("drops an id the server says belongs to a different request", () => {
        expect(shouldKeepClientMessageId(new ChatError("Used for another message", { code: "client_message_id_reused", isRefusal: true }))).toBe(false);
    });
});

describe(hasPromptPossiblySaved, () => {
    it("counts a try that got no answer, or was told the first try is still saving, as one that may have saved the prompt", () => {
        expect(hasPromptPossiblySaved(new ChatError("The gateway did not answer in time."))).toBe(true);
        expect(hasPromptPossiblySaved(new ChatError("This message is still being sent.", { code: "chat_start_in_progress" }))).toBe(true);
    });

    it("does not count a refusal, which says the prompt was not taken", () => {
        expect(hasPromptPossiblySaved(new ChatError("Rate limited", { isRefusal: true }))).toBe(false);
    });
});

describe(replyCheckAnnouncement, () => {
    it("says the reply is in the chat when it was found", () => {
        expect(replyCheckAnnouncement("confirmed")).toContain("The reply is in the chat");
    });

    it("says an acknowledged send was sent, and only its reply unconfirmed, with where to check", () => {
        const spoken = replyCheckAnnouncement("unconfirmed");

        expect(spoken).toContain("Message sent");
        expect(spoken).toContain("reply is not confirmed");
        expect(spoken).toContain("chat history");
        expect(spoken).not.toContain("may have been sent");
    });

    it("keeps 'may have been sent' for a send whose start got no answer", () => {
        const spoken = failedSendAnnouncement(new ChatError("The gateway did not answer in time."), "requested");

        expect(spoken).toContain("Could not confirm the message was sent");
        expect(spoken).not.toContain("Message sent");
    });
});

describe(failedSendAnnouncement, () => {
    it("says a refusal, or a send that never went out, was not sent", () => {
        expect(failedSendAnnouncement(new ChatError("Rate limited", { isRefusal: true }), "requested")).toContain("Message not sent");
        expect(failedSendAnnouncement(new ChatError("Your sign-in expired."), "before-request")).toContain("Message not sent");
    });

    it("does not say not sent when an earlier try may have been saved, even for a refusal", () => {
        expect(failedSendAnnouncement(new ChatError("Rate limited", { isRefusal: true }), "requested", true)).toContain("Could not confirm");
    });

    it("does not claim a try with no answer was not sent", () => {
        expect(failedSendAnnouncement(new ChatError("The gateway did not answer in time."), "requested")).toContain("Could not confirm");
    });
});

describe(failedSendMessage, () => {
    it("says a send that may have reached the server is safe to resend", () => {
        expect(failedSendMessage(new ChatError("The gateway did not answer in time."), "requested")).toBe(
            `The gateway did not answer in time. ${MAY_HAVE_BEEN_SENT_NOTICE}`,
        );
    });

    it("shows a refusal, and a failure before the request, as they are", () => {
        expect(failedSendMessage(new ChatError("Rate limited", { isRefusal: true }), "requested")).toBe("Rate limited");
        expect(failedSendMessage(new ChatError("Your sign-in expired."), "before-request")).toBe("Your sign-in expired.");
    });

    it("does not say a stopped send may have been sent unless a try went out", () => {
        const aborted = new Error("Aborted");

        expect(failedSendMessage(aborted, "before-request", { isAborted: true })).toBe(STOPPED_BEFORE_SENDING_MESSAGE);
        expect(failedSendMessage(aborted, "requested", { isAborted: true })).toBe(`The send was stopped. ${MAY_HAVE_BEEN_SENT_NOTICE}`);
        // Stopped while it waited for the agent to open: every try so far was refused, so nothing was taken.
        const opening = new ChatError("Still opening.", { code: "session_starting", isRefusal: true });

        expect(failedSendMessage(opening, "requested", { isAborted: true })).toBe(STOPPED_BEFORE_SENDING_MESSAGE);
        // The try before that one got no answer: it may have been taken, and the two are not told as one "was not sent" and one "may have been".
        expect(failedSendMessage(opening, "requested", { hasEarlierTry: true, isAborted: true })).toBe(`The send was stopped. ${MAY_HAVE_BEEN_SENT_NOTICE}`);
    });

    it("does not promise that a resend is safe once the id of the first try is lost", () => {
        const reused = new ChatError("Used for another message.", { code: "client_message_id_reused", isRefusal: true });

        expect(failedSendMessage(reused, "requested")).toBe("Used for another message.");
        expect(failedSendMessage(reused, "requested", { hasEarlierTry: true })).toContain("resending it can send it twice");
        expect(failedSendMessage(reused, "requested", { hasEarlierTry: true })).not.toContain("will not send it twice");
    });

    it("says of files the server has deleted that they must go, and not that an earlier try may have been saved: it looks for them only if none was", () => {
        const gone = new ChatError("File not found", { isRefusal: true, status: 404 });

        expect(failedSendMessage(gone, "requested", { hasEarlierTry: true })).toBe(FILES_GONE_MESSAGE);
    });

    it("does not call a send still being saved a failure", () => {
        expect(failedSendMessage(new ChatError("This message is still being sent.", { code: "chat_start_in_progress" }), "requested")).toBe(STILL_SENDING_MESSAGE);
    });
});
