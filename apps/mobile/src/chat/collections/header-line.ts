import type { CollectionSummary } from "./status";
import type { CollectionText } from "./text";

/** The colours of the dots: the same nine names the backend allows. A name this build does not know reads as gray. */
const DOT_COLORS: Readonly<Record<string, string>> = {
    amber: "#f59e0b",
    blue: "#3b82f6",
    gray: "#6b7280",
    green: "#22c55e",
    orange: "#f97316",
    pink: "#ec4899",
    red: "#ef4444",
    teal: "#14b8a6",
    violet: "#8b5cf6",
};

export const dotColor = (color: string): string => DOT_COLORS[color] ?? DOT_COLORS.gray ?? "#6b7280";

/**
 * The line under a collection's name: how many chats it shows and its most urgent state. A state that asks the person says how many
 * chats wait. A collection whose members are all archived says so. No state is claimed while the list is only the saved copy.
 */
export const headerLine = (summary: CollectionSummary, text: CollectionText): string => {
    const parts = [String(summary.shownCount)];

    if (summary.shownCount === 0 && summary.archivedCount > 0) {
        parts.push(text.allArchived);

        return parts.join(" · ");
    }

    switch (summary.status) {
        case "failed": {
            parts.push(text.stateFailed);
            break;
        }
        case "needsYou": {
            parts.push(`${text.stateNeedsYou} (${String(summary.waiting ?? 0)})`);
            break;
        }
        case "unread": {
            parts.push(text.stateUnread);
            break;
        }
        case "working": {
            parts.push(text.stateWorking);
            break;
        }
        default: {
            break;
        }
    }

    return parts.join(" · ");
};
