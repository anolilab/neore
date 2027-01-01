"use client";

import "./hiding-sign.css";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { EyeSlashIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useEffect } from "react";

import RecordedShortcut from "@/features/keyboard/components/recorded-shortcut";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { showInfo } from "@/lib/toast";

import { copyWithCoveredValues } from "../lib/covered-values";
import { isHiding, setHiding, useHiding } from "../lib/hiding";

/**
 * The sign at the bottom of the window while hiding is on, and the shortcut that turns it on. The page gives the sign its own room
 * (`hiding-sign.css`), so it lies on no control. It is seen in the shared window too: it says that hiding is on, and nothing else.
 */
const HidingHost: FC = () => {
    const { t } = useLingui();
    const isOn = useHiding();
    const shortcut = useUIStateStore((state) => state.keyboardShortcuts.hideWhileSharing);

    useEffect(() => {
        if (!isOn) {
            return undefined;
        }

        document.addEventListener("copy", copyWithCoveredValues);

        return () => document.removeEventListener("copy", copyWithCoveredValues);
    }, [isOn]);

    // Only ever on: a second press by mistake must not show what the first one covered.
    const hide = () => {
        if (isHiding()) {
            showInfo(t`Hiding is already on. Turn it off at the bottom of the window.`);
        } else {
            setHiding(true);
        }
    };

    return (
        <>
            <RecordedShortcut command="hideWhileSharing" description="Hide private details" onShortcut={hide} shortcut={shortcut} />
            <div data-hiding-sign={isOn ? "on" : "off"} role="status">
                {isOn && (
                    <>
                        <EyeSlashIcon aria-hidden="true" className="size-4 shrink-0" />
                        <span className="truncate font-medium">{t`Hiding is on`}</span>
                        <Button className="h-6 px-2 text-xs pointer-coarse:h-11" onClick={() => setHiding(false)} size="sm" type="button" variant="outline">
                            {t`Turn off`}
                        </Button>
                    </>
                )}
            </div>
        </>
    );
};

export default HidingHost;
