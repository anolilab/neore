"use client";

import { useLingui } from "@lingui/react/macro";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import type { FC } from "react";

import { useThreadListUIStore } from "../thread-list/stores/thread-list-ui-store";
import { SHARED_SWITCH_ATTRIBUTE } from "./focus-handoff";
import { useSharedView } from "./use-shared-threads";

/** Full width halves, and 44 px tall on a touch screen (the product's `any-pointer-coarse` rule); a mouse keeps the compact height. */
const TOUCH_TARGET = "flex-1 any-pointer-coarse:min-h-11";

/** The Mine and Shared switch under the organization and team switchers: the person's own chats, or those other people shared with them. */
const SharedViewSwitch: FC = () => {
    const { t } = useLingui();
    const { canShow, isShared, setShared } = useSharedView();
    const exitSelectionMode = useThreadListUIStore((state) => state.exitSelectionMode);

    if (!canShow) {
        return null;
    }

    const handleChange = (value: ReadonlyArray<unknown> | undefined) => {
        // A press on the side already chosen would clear the group: one side is always chosen.
        const [chosen] = value ?? [];

        if (chosen !== "mine" && chosen !== "shared") {
            return;
        }

        // A selection made on one side would stay selected, unseen, on the other, and bulk delete acts on all of it.
        exitSelectionMode();
        setShared(chosen === "shared");
    };

    return (
        <ToggleGroup
            {...{ [SHARED_SWITCH_ATTRIBUTE]: "" }}
            aria-label={t`Chats to show`}
            className="w-full"
            onValueChange={handleChange}
            value={[isShared ? "shared" : "mine"]}
            variant="outline"
        >
            <ToggleGroupItem className={TOUCH_TARGET} value="mine">
                {t`Mine`}
            </ToggleGroupItem>
            <ToggleGroupItem className={TOUCH_TARGET} value="shared">
                {t`Shared`}
            </ToggleGroupItem>
        </ToggleGroup>
    );
};

export default SharedViewSwitch;
