"use client";

import { pastModelOf } from "@neore/ai/models";
import { ProviderIcon } from "@neore/ui/components/ai-elements/provider-icon";
import type { FC } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";

interface MessageModelBadgeProps {
    model?: string | null;
}

const MessageModelBadge: FC<MessageModelBadgeProps> = ({ model }) => {
    const models = useFeatureFlaggedModels();
    const { data: userSettings } = useUserSettings();

    if (!model) {
        return null;
    }

    const modelDefinition = models.find((m) => m.id === model);
    // The reply is the retired model's own, whatever runs its chats now.
    const { maker, name } = pastModelOf(model, () => modelDefinition);

    return (
        <div className="text-muted-foreground ml-1 flex items-center gap-1.5 text-xs">
            {maker && <ProviderIcon className="size-3 shrink-0" provider={modelDefinition?.provider || maker} providerIcon={maker} />}
            <span>{userSettings?.modelNicknames?.[model] || (name ?? model)}</span>
        </div>
    );
};

export default MessageModelBadge;
