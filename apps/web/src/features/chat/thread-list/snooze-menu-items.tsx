import { useLingui } from "@lingui/react/macro";
import type { SnoozeChoice } from "@neore/client-runtime";
import { DropdownMenuItem } from "@neore/ui/components/responsive-dropdown-menu";

import { useRequestWords } from "@/features/develop/lib/use-request-noun";

interface SnoozeMenuItemsProps {
    onPickTime: () => void;
    onSnooze: (choice: SnoozeChoice) => void;
    /** Given only while the chat is snoozed. */
    onUnsnooze?: () => void;
    /** How many open pull requests the chat is linked to: with none there is nothing to wait for, with several the first that changes ends it. */
    openPullRequests: number;
}

/** A chat's snooze choices, the same in the row's own snooze menu and in the options menu of a touch screen. */
const SnoozeMenuItems = ({ onPickTime, onSnooze, onUnsnooze, openPullRequests }: SnoozeMenuItemsProps) => {
    const { t } = useLingui();
    const { requestNoun, requestNouns } = useRequestWords();

    return (
        <>
            <DropdownMenuItem onClick={() => onSnooze("hour")}>{t`Snooze 1 hour`}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onSnooze("tomorrow")}>{t`Snooze until tomorrow 09:00`}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onSnooze("nextWeek")}>{t`Snooze until next week`}</DropdownMenuItem>
            <DropdownMenuItem onClick={onPickTime}>{t`Snooze until…`}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onSnooze("untilWoken")}>{t`Snooze until I wake it`}</DropdownMenuItem>
            {openPullRequests > 0 && (
                <DropdownMenuItem onClick={() => onSnooze("pullRequestChange")}>
                    {openPullRequests === 1 ? t`Snooze until its ${requestNoun} changes` : t`Snooze until any of its ${requestNouns} changes`}
                </DropdownMenuItem>
            )}
            {onUnsnooze && <DropdownMenuItem onClick={onUnsnooze}>{t`Unsnooze`}</DropdownMenuItem>}
        </>
    );
};

export default SnoozeMenuItems;
