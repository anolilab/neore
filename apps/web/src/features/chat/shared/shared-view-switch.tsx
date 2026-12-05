"use client";

import { useLingui } from "@lingui/react/macro";
import { Tabs, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import type { FC } from "react";

import { useThreadListUIStore } from "../thread-list/stores/thread-list-ui-store";
import { useSharedView } from "./use-shared-threads";

/** The Mine and Shared switch under the organization and team switchers: the person's own chats, or those other people shared with them. */
const SharedViewSwitch: FC = () => {
    const { t } = useLingui();
    const { canShow, isShared, setShared } = useSharedView();
    const exitSelectionMode = useThreadListUIStore((state) => state.exitSelectionMode);

    if (!canShow) {
        return null;
    }

    const handleChange = (value: unknown) => {
        // A selection made on one side would stay selected, unseen, on the other, and bulk delete acts on all of it.
        exitSelectionMode();
        setShared(value === "shared");
    };

    return (
        <Tabs onValueChange={handleChange} value={isShared ? "shared" : "mine"}>
            <TabsList aria-label={t`Chats to show`} className="grid w-full grid-cols-2">
                <TabsTrigger value="mine">{t`Mine`}</TabsTrigger>
                <TabsTrigger value="shared">{t`Shared`}</TabsTrigger>
            </TabsList>
        </Tabs>
    );
};

export default SharedViewSwitch;
