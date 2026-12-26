import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";

/** A card whose settings could not be read: it says so, because an owner would take a missing card for a setting that is not there. */
const CardReadError = ({
    className,
    classNames,
    onRetry,
    title,
}: Pick<SettingsCardProperties, "className" | "classNames" | "title"> & { onRetry: () => void }) => {
    const { t } = useLingui();

    return (
        <SettingsCard className={className} classNames={classNames} title={title}>
            <CardContent className="flex flex-wrap items-center gap-3 py-3" role="alert">
                <p className="text-sm">{t`These settings could not be loaded.`}</p>
                <Button onClick={onRetry} size="sm" variant="outline">{t`Try again`}</Button>
            </CardContent>
        </SettingsCard>
    );
};

export default CardReadError;
