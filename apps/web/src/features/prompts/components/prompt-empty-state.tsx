"use client";

import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { FileTextIcon, PlusIcon } from "@phosphor-icons/react";

interface PromptEmptyStateProps {
    isLoggedIn?: boolean;
    onCreatePrompt: () => void;
    promptCount?: {
        canCreate: boolean;
        count: number;
        isPremium: boolean;
        limit: number | null;
    } | null;
}

const PromptEmptyState = ({ isLoggedIn, onCreatePrompt, promptCount }: PromptEmptyStateProps) => {
    const { t } = useLingui();

    return (
        <div className="surface-raised flex min-h-80 flex-col items-center justify-center gap-4 rounded-xl p-8 text-center">
            <div className="surface-well flex size-12 items-center justify-center rounded-xl">
                <FileTextIcon aria-hidden="true" className="text-muted-foreground size-6" />
            </div>
            <div className="space-y-2">
                <h2 className="text-sm font-semibold">{t`No prompts yet`}</h2>
                <p className="text-muted-foreground max-w-sm text-sm">
                    {t`Create your first prompt to use as a system prompt for your chats. You can also use them via slash commands.`}
                </p>
            </div>
            {!isLoggedIn && (
                <Alert className="max-w-sm">
                    <AlertDescription>{t`Please log in to create prompts`}</AlertDescription>
                </Alert>
            )}
            {isLoggedIn && promptCount && !promptCount.isPremium && (
                <Alert className="max-w-sm">
                    <AlertDescription>
                        {promptCount.canCreate
                            ? t`Free accounts can create up to 3 prompts. Upgrade to Pro for unlimited prompts.`
                            : t`You've reached the free account limit of 3 prompts. Upgrade to Pro to create more.`}
                    </AlertDescription>
                </Alert>
            )}
            <Button className="pointer-coarse:min-h-11" disabled={!isLoggedIn || (promptCount ? !promptCount.canCreate : false)} onClick={onCreatePrompt}>
                <PlusIcon className="mr-2 size-4" />
                {t`Create Prompt`}
            </Button>
        </div>
    );
};

export default PromptEmptyState;
