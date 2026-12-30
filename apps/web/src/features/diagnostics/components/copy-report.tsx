import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CopyIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { toast } from "sonner";

import { readUsageNow, readUsagePast } from "@/lib/native/device-usage";

import { usageReport } from "../lib/report";

const copyReport = async (): Promise<void> => {
    const [now, past] = await Promise.all([readUsageNow(), readUsagePast("week")]);

    await navigator.clipboard.writeText(usageReport(now, past, navigator.userAgent));
};

/** Puts the figures on the clipboard for a support request: no title of a chat, no path (`lib/report.ts`). */
const CopyReport: FC = () => {
    const { t } = useLingui();

    return (
        <Button
            onClick={() => {
                toast.promise(copyReport(), {
                    error: t`The report could not be copied`,
                    loading: t`Measuring…`,
                    success: t`Report copied. It holds no chat titles and no paths.`,
                });
            }}
            size="sm"
            variant="outline"
        >
            <CopyIcon aria-hidden="true" />
            {t`Copy report`}
        </Button>
    );
};

export default CopyReport;
