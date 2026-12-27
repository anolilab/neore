import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { BuildingsIcon } from "@phosphor-icons/react";

import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { authViewSearch, SSO_PATH } from "@/features/auth/lib/auth-view-paths";

import type { AuthCardClassNames } from "./auth-card";

interface SsoButtonProperties {
    classNames?: AuthCardClassNames;
    isSubmitting?: boolean;
    /** Where the flow returns to; carried onto the page this links to. */
    redirectTo?: string;
}

/** To the page that finds a company's own sign-in by address. */
const SsoButton = ({ classNames, isSubmitting, redirectTo }: SsoButtonProperties) => {
    const { navigate } = useAuth();
    const { t } = useLingui();

    return (
        <Button
            className={cn("w-full", classNames?.form?.button, classNames?.form?.outlineButton)}
            disabled={isSubmitting}
            onClick={() => {
                navigate(`${SSO_PATH}${authViewSearch(redirectTo)}`);
            }}
            type="button"
            variant="outline"
        >
            <BuildingsIcon />
            {t`Sign in with your company`}
        </Button>
    );
};

export default SsoButton;
