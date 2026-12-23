import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { TriangleAlert } from "lucide-react";
import type { FC } from "react";
import { useEffect, useId, useState } from "react";

import type { DeviceLoad, LoadWarning } from "../lib/load-warnings";
import { currentLoadWarnings, hiddenLoadKey, hideLoadWarning, showHiddenLoadWarnings, useHiddenLoadWarnings } from "../lib/load-warnings";

/** How often the age of a report is judged again: a computer that goes offline sends nothing that would redraw this. */
const CLOCK_MS = 15_000;

/**
 * The warnings a paired computer raises about itself, each with a button to hide it. `restorable` adds the way back
 * (the Devices page, not the composer).
 */
const DeviceLoadWarnings: FC<{ device: { _id: string; lastSeenAt?: number; load?: DeviceLoad } | undefined; restorable?: boolean }> = ({
    device,
    restorable = false,
}) => {
    const { t } = useLingui();
    const baseId = useId();
    const hidden = useHiddenLoadWarnings();
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);

        return () => clearInterval(timer);
    }, []);

    if (device === undefined) {
        return null;
    }

    const raised = currentLoadWarnings(device, now);
    const shown = raised.filter((warning) => !hidden.has(hiddenLoadKey(device._id, warning)));

    if (raised.length === 0 || (shown.length === 0 && !restorable)) {
        return null;
    }

    const text: Record<LoadWarning, string> = {
        highCpu: t`The processor on this computer has been very busy for a while. Agent runs may be slow.`,
        lowDisk: t`This computer is low on disk space. Agent runs may fail when they write files.`,
        lowMemory: t`This computer is low on memory. Agent runs may be slow or stop.`,
    };

    return (
        <div className="space-y-1" role="status">
            {shown.map((warning) => (
                <div className="flex items-center gap-2 text-sm" key={warning}>
                    <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
                    <p className="min-w-0 flex-1" id={`${baseId}-${warning}`}>
                        {text[warning]}
                    </p>
                    <Button aria-describedby={`${baseId}-${warning}`} onClick={() => hideLoadWarning(device._id, warning)} size="sm" variant="ghost">
                        {t`Hide`}
                    </Button>
                </div>
            ))}
            {restorable && shown.length < raised.length && (
                <Button onClick={() => showHiddenLoadWarnings(device._id)} size="sm" variant="link">
                    {t`Show hidden warnings`}
                </Button>
            )}
        </div>
    );
};

export default DeviceLoadWarnings;
