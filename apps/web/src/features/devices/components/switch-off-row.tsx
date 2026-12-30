"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { PropsWithChildren } from "react";
import { toast } from "sonner";

interface SwitchOffRowProps<Args> {
    args: Args;
    /** What is said once it is off. */
    done: string;
    /** The button's name for a screen reader: which switch, on which computer. */
    label: string;
    switchOff: { isPending: boolean; mutate: (args: Args, settled: { onError: () => void; onSuccess: () => void }) => void };
}

/** A switch of a computer that is on. Off can be chosen here; on only in the computer's own window. */
const SwitchOffRow = <Args,>({ args, children, done, label, switchOff }: PropsWithChildren<SwitchOffRowProps<Args>>) => {
    const { t } = useLingui();

    return (
        <div className="flex flex-wrap items-center justify-between gap-2">
            {children}
            <Button
                aria-label={label}
                disabled={switchOff.isPending}
                onClick={() => {
                    switchOff.mutate(args, {
                        onError: () => {
                            toast.error(t`Could not turn it off. Try again.`);
                        },
                        onSuccess: () => {
                            toast.success(done);
                        },
                    });
                }}
                size="sm"
                variant="outline"
            >
                {t`Turn off`}
            </Button>
        </div>
    );
};

export default SwitchOffRow;
