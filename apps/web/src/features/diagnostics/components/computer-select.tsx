import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

import type { UsageComputer } from "../hooks/use-usage-computers";

interface ComputerSelectProps {
    computers: ReadonlyArray<UsageComputer>;
    onPick: (key: string) => void;
    picked: string;
    /** Named, so that nobody looks for them: their figures cannot be shown. */
    servers: ReadonlyArray<string>;
}

/** Which computer the page shows. */
const ComputerSelect: FC<ComputerSelectProps> = ({ computers, onPick, picked, servers }) => {
    const { t } = useLingui();

    return (
        <select
            aria-label={t`Computer`}
            className="border-input bg-background h-8 max-w-full min-w-0 rounded-md border px-2 text-sm"
            onChange={(event) => onPick(event.target.value)}
            value={picked}
        >
            {computers.map(({ isOnline, key, name }) => (
                <option key={key} value={key}>
                    {isOnline ? name : t`${name} (offline)`}
                </option>
            ))}
            {servers.map((name) => (
                <option disabled key={name}>
                    {t`${name} (not available for servers yet)`}
                </option>
            ))}
        </select>
    );
};

export default ComputerSelect;
