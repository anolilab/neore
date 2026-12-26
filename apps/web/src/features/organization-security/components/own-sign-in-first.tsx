import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";

import { useOpenSettings } from "@/components/settings/settings-link";

import type { SignInRuleQuestion } from "../hooks/use-sign-in-rule";
import ConfirmSecondFactorDialog from "./confirm-second-factor-dialog";

/** What an owner is asked when the rule they set would refuse their own sign-in: a code, or to set two-factor up. */
const OwnSignInFirst = ({
    asks,
    onAsk,
    onConfirmed,
}: {
    asks: SignInRuleQuestion | undefined;
    onAsk: (question: SignInRuleQuestion | undefined) => void;
    onConfirmed: () => Promise<void>;
}) => {
    const { t } = useLingui();
    const openSettings = useOpenSettings();

    return (
        <>
            <ConfirmSecondFactorDialog
                description={t`Enter a code first, so this rule does not lock you out yourself.`}
                onConfirmed={onConfirmed}
                onOpenChange={(open) => onAsk(open ? "code" : undefined)}
                open={asks === "code"}
            />
            {asks === "setup" && (
                <div className="flex flex-wrap items-center gap-3 px-4 pb-4" role="alert">
                    <p className="text-destructive text-sm">{t`Your own account has no second factor, so this would lock you out. Set it up first.`}</p>
                    <Button onClick={() => openSettings("auth-security")} size="sm" variant="outline">{t`Open security settings`}</Button>
                </div>
            )}
        </>
    );
};

export default OwnSignInFirst;
