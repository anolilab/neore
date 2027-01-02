import { Trans, useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

const LINK = "focus-visible:ring-ring rounded-xs underline underline-offset-4 outline-none focus-visible:ring-2";

/** Beside every button that leads to a purchase: whose contract it is, under which terms, and the two ways out of it. */
const ContractNotice: FC<{ className?: string }> = ({ className }) => {
    const { t } = useLingui();

    return (
        <div className={cn("text-muted-foreground space-y-1 text-sm text-pretty", className)}>
            <p>
                <Trans>
                    Paid plans are sold by Creem, which shows the total price with tax before you order. The{" "}
                    <Link className={LINK} to="/agb">
                        terms
                    </Link>{" "}
                    and the{" "}
                    <Link className={LINK} to="/widerruf">
                        right of withdrawal
                    </Link>{" "}
                    apply.
                </Trans>
            </p>
            <p className="flex flex-wrap gap-x-4 gap-y-1">
                <Link className={LINK} to="/kuendigen">
                    {t`Cancel contracts here`}
                </Link>
                <Link className={LINK} to="/widerrufen">
                    {t`Withdraw from a contract`}
                </Link>
            </p>
        </div>
    );
};

export default ContractNotice;
