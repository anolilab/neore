import type { PageContext } from "@/page-context/build";
import { PageContextError } from "@/page-context/build";

export type OfferedSend = { status: "cancelled" } | { message: string; status: "unreadable" } | { sent: boolean; status: "done" };

/**
 * A send that reads the page on offer first. The read takes time, and the person can leave the chat, remove the page or sign in
 * as someone else meanwhile; `isCurrent` is asked once the page is read, and when it says no, nothing goes out: neither the text
 * nor the page, and no message is shown for it.
 */
export const sendOfferedPage = async (parts: {
    capture: () => Promise<PageContext>;
    isCurrent: () => boolean;
    send: (pageContext: PageContext) => Promise<boolean>;
}): Promise<OfferedSend> => {
    let context: PageContext;

    try {
        context = await parts.capture();
    } catch (error) {
        if (!parts.isCurrent()) {
            return { status: "cancelled" };
        }

        return { message: error instanceof PageContextError ? error.message : "Could not read this page.", status: "unreadable" };
    }

    if (!parts.isCurrent()) {
        return { status: "cancelled" };
    }

    return { sent: await parts.send(context), status: "done" };
};
