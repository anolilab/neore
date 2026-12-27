import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { EnvelopeIcon, LockIcon } from "@phosphor-icons/react";

import { useAuth } from "@/features/auth/lib/auth-ui-provider";

import type { AuthView } from "../../lib/auth-view-paths";
import { authViewSearch } from "../../lib/auth-view-paths";
import type { AuthCardClassNames } from "./auth-card";

interface MagicLinkButtonProperties {
    classNames?: AuthCardClassNames;
    isSubmitting?: boolean;
    /** Where the flow returns to; carried onto the view this links to. */
    redirectTo?: string;
    view: AuthView;
}

const MagicLinkButton = ({ classNames, isSubmitting, redirectTo, view }: MagicLinkButtonProperties) => {
    const { basePath, credentials, navigate, viewPaths } = useAuth();
    const { t } = useLingui();

    return (
        <Button
            className={cn("w-full", classNames?.form?.button, classNames?.form?.outlineButton)}
            disabled={isSubmitting}
            onClick={() => {
                navigate(`${basePath}/${view === "MAGIC_LINK" || !credentials ? viewPaths.SIGN_IN : viewPaths.MAGIC_LINK}${authViewSearch(redirectTo)}`);
            }}
            type="button"
            variant="outline"
        >
            {view === "MAGIC_LINK" ? <LockIcon className={classNames?.form?.icon} /> : <EnvelopeIcon className={classNames?.form?.icon} />}
            {view === "MAGIC_LINK" ? t`Sign in with password` : t`Sign in with magic link`}
        </Button>
    );
};

export default MagicLinkButton;
