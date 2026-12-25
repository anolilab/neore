import { useLingui } from "@lingui/react/macro";
import { DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@neore/ui/components/responsive-dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { RunnerFilter } from "./lib/runner-filter";
import { CLOUD_RUNNER } from "./lib/runner-filter";

const EVERYWHERE = "everywhere";

interface RunnerFilterItemsProps {
    onSelect: (runner: RunnerFilter | undefined) => void;
    selected: RunnerFilter | undefined;
}

/** The "Runs on" choices: everywhere, the cloud, or one of the person's paired computers. Mounted with the open submenu, so the computers are read only then. */
const RunnerFilterItems: FC<RunnerFilterItemsProps> = ({ onSelect, selected }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: devices, isPending } = useQuery(crpc.devices.functions.listDevices.queryOptions({}));

    return (
        <>
            <DropdownMenuRadioGroup onValueChange={(value) => onSelect(value === EVERYWHERE ? undefined : value)} value={selected ?? EVERYWHERE}>
                <DropdownMenuRadioItem value={EVERYWHERE}>{t`Everywhere`}</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value={CLOUD_RUNNER}>{t`Cloud`}</DropdownMenuRadioItem>
                {devices?.map((device) => (
                    <DropdownMenuRadioItem key={device._id} value={device._id}>
                        <span className="truncate">{device.name}</span>
                    </DropdownMenuRadioItem>
                ))}
            </DropdownMenuRadioGroup>
            {!isPending && (devices ?? []).length === 0 && (
                <DropdownMenuGroup>
                    <DropdownMenuLabel className="font-normal">{t`No paired computers`}</DropdownMenuLabel>
                </DropdownMenuGroup>
            )}
        </>
    );
};

export default RunnerFilterItems;
