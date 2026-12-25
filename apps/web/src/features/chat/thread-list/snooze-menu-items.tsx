import { useLingui } from "@lingui/react/macro";
import type { SnoozeChoice } from "@neore/client-runtime";
import { DropdownMenuItem } from "@neore/ui/components/responsive-dropdown-menu";

interface SnoozeMenuItemsProps {
    onPickTime: () => void;
    onSnooze: (choice: SnoozeChoice) => void;
    /** Given only while the chat is snoozed. */
    onUnsnooze?: () => void;
}

/** A chat's snooze choices, the same in the row's own snooze menu and in the options menu of a touch screen. */
const SnoozeMenuItems = ({ onPickTime, onSnooze, onUnsnooze }: SnoozeMenuItemsProps) => {
    const { t } = useLingui();

    return (
        <>
            <DropdownMenuItem onClick={() => onSnooze("hour")}>{t`Snooze 1 hour`}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onSnooze("tomorrow")}>{t`Snooze until tomorrow 09:00`}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onSnooze("nextWeek")}>{t`Snooze until next week`}</DropdownMenuItem>
            <DropdownMenuItem onClick={onPickTime}>{t`Snooze until…`}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onSnooze("untilWoken")}>{t`Snooze until I wake it`}</DropdownMenuItem>
            {onUnsnooze && <DropdownMenuItem onClick={onUnsnooze}>{t`Unsnooze`}</DropdownMenuItem>}
        </>
    );
};

export default SnoozeMenuItems;
