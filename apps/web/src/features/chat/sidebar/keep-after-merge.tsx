import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Label } from "@neore/ui/components/label";
import { Switch } from "@neore/ui/components/switch";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useId, useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useThreadPullRequests } from "@/features/develop/lib/use-develop";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

/** Whether a merged pull request leaves the chat open, and who decided it (`threads.keepAfterMerge`). */
export interface KeepAfterMergeMark {
    by: "agent" | "owner";
    keep: boolean;
}

/**
 * The owner's switch over the archive a merge brings: shown while the chat is marked, by the agent or by them, and in a chat with
 * a linked pull request while their setting archives merged chats.
 */
const KeepAfterMerge: FC<{ mark: KeepAfterMergeMark | undefined; threadId: string }> = ({ mark, threadId }) => {
    const { t } = useLingui();
    const id = useId();
    const crpc = useCRPC();
    const { data: settings } = useUserSettings();
    const { data: links } = useThreadPullRequests(threadId);
    const save = useMutation(
        crpc.source_control.merge_keep.setKeepAfterMerge.mutationOptions({ onError: () => showError(t`Could not save this for the chat. Try again.`) }),
    );
    // Once shown it stays: turning it off must not take the switch away from under the focus.
    const [shown, setShown] = useState(false);
    const applies = mark?.keep === true || (settings?.autoArchiveMergedChats === true && (links?.length ?? 0) > 0);

    if (applies && !shown) {
        setShown(true);
    }

    if (!applies && !shown) {
        return null;
    }

    const keep = save.isPending ? save.variables.keep : mark?.keep === true;

    return (
        <div className="mt-2 flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
                <Label className="text-sm font-normal" htmlFor={id}>
                    {t`Keep this chat open after the merge`}
                </Label>
                <p className="text-muted-foreground text-xs" id={`${id}-description`}>
                    {keep && mark?.by === "agent"
                        ? t`The assistant turned this on because work is left to do here.`
                        : t`While this is on, a merged pull request does not archive this chat. It can still be archived for inactivity.`}
                </p>
            </div>
            <Switch
                aria-describedby={`${id}-description`}
                checked={keep}
                className="mt-0.5"
                disabled={save.isPending}
                id={id}
                onCheckedChange={(checked) => save.mutate({ keep: checked, threadId: threadId as Id<"threads"> })}
            />
        </div>
    );
};

export default KeepAfterMerge;
