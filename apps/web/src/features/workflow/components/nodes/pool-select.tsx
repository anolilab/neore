import { Trans, useLingui } from "@lingui/react/macro";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Label } from "@ui/components/label";
import { useState } from "react";

import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";

import SharedLimitsDialog from "../shared-limits-dialog";
import CompactSelect from "./compact-select";

const NONE = "";
const MANAGE = "\u{0}manage";

/** The shared limit a step takes turns under, and the way to change those limits. */
const PoolSelect = ({ onChange, pool }: { onChange: (pool: string | undefined) => void; pool: string | undefined }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { isAuthenticated } = useLunoraAuth();
    const [isManaging, setIsManaging] = useState(false);
    const { data: pools = [] } = useQuery(crpc.workflow.pools.listPools.queryOptions(isAuthenticated ? {} : skipToken));
    // A limit from somebody else's workflow, or a deleted one: the step then runs one at a time.
    const isUnknown = pool !== undefined && pools.every(({ name }) => name !== pool);

    return (
        <div className="space-y-1.5">
            <Label className="text-muted-foreground text-xs">
                <Trans>Shared limit</Trans>
            </Label>
            <CompactSelect
                items={[
                    { label: t`None`, value: NONE },
                    ...pools.map(({ limit, name }) => {
                        return { label: t`${name} (${limit} at once)`, value: name };
                    }),
                    ...(isUnknown ? [{ label: t`${pool} (one at a time)`, value: pool }] : []),
                    { label: t`Manage shared limits…`, value: MANAGE },
                ]}
                label={t`Shared limit`}
                onSelect={(next) => {
                    if (next === MANAGE) {
                        setIsManaging(true);
                    } else {
                        onChange(next === NONE ? undefined : next);
                    }
                }}
                value={pool ?? NONE}
            />
            {isManaging && (
                <SharedLimitsDialog
                    onClose={() => {
                        setIsManaging(false);
                    }}
                    pools={pools}
                />
            )}
        </div>
    );
};

export default PoolSelect;
