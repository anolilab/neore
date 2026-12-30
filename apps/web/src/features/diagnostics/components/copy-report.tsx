import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CopyIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { use } from "react";
import { toast } from "sonner";

import type { UsageComputer } from "../hooks/use-usage-computers";
import { UsageComputerContext } from "../hooks/use-usage-computers";
import { usageReport } from "../lib/report";

const reportOf = async ({ isHere, reader }: UsageComputer): Promise<string> => {
    const [now, past] = await Promise.all([reader.readNow(), reader.readPast("week")]);

    return usageReport(now, past, isHere ? navigator.userAgent : `asked from another device: ${navigator.userAgent}`);
};

/** The item takes the promise of the text: written only once a computer elsewhere has answered, a browser no longer counts it as the person's click. */
const copyReport = async (computer: UsageComputer): Promise<void> => {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": reportOf(computer) })]);
};

/** Puts the figures on the clipboard for a support request: no title of a chat, no path (`lib/report.ts`). */
const CopyReport: FC = () => {
    const { t } = useLingui();
    const computer = use(UsageComputerContext);

    return (
        <Button
            onClick={() => {
                toast.promise(copyReport(computer), {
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
