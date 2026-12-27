import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { EnvelopeIcon, LockIcon } from "@phosphor-icons/react";

import { useAuth } from "@/features/auth/lib/auth-ui-provider";

import type { AuthView } from "../../lib/auth-view-paths";
import { authViewSearch } from "../../lib/auth-view-paths";
import type { AuthCardClassNames } from "./auth-card";

interface EmailOTPButtonProperties {
    classNames?: AuthCardClassNames;
    isSubmitting?: boolean;
    /** Where the flow returns to; carried onto the view this links to. */
    redirectTo?: string;
    view: AuthView;
}

const EmailOTPButton = ({ classNames, isSubmitting, redirectTo, view }: EmailOTPButtonProperties) => {
    const { basePath, navigate, viewPaths } = useAuth();
    const { t } = useLingui();

    return (
        <Button
            className={cn("w-full", classNames?.form?.button, classNames?.form?.outlineButton)}
            disabled={isSubmitting}
            onClick={() => {
                navigate(`${basePath}/${view === "EMAIL_OTP" ? viewPaths.SIGN_IN : viewPaths.EMAIL_OTP}${authViewSearch(redirectTo)}`);
            }}
            type="button"
            variant="outline"
        >
            {view === "EMAIL_OTP" ? <LockIcon className={classNames?.form?.icon} /> : <EnvelopeIcon className={classNames?.form?.icon} />}
            {view === "EMAIL_OTP" ? t`Sign in with password` : t`Sign in with email code`}
        </Button>
    );
};

export default EmailOTPButton;
