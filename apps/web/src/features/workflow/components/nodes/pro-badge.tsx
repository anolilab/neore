import { Trans } from "@lingui/react/macro";

/** The marker on a model row that a free plan cannot run. */
const ProBadge = () => (
    <span className="text-muted-foreground ml-1 text-xs">
        <Trans>Pro</Trans>
    </span>
);

export default ProBadge;
