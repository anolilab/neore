import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import { PlusIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { toast } from "sonner";

export interface AddDeviceKind {
    description: string;
    key: string;
    label: string;
    /** Why this kind cannot be started from here; unset when it can. */
    off?: string;
    onSelect: () => void;
}

/**
 * The kinds of device there are to add. One that cannot be started from this page stays in the list with its reason, so the
 * person sees it exists; choosing it says the reason again instead of doing nothing. It is not `disabled`, which would take it
 * out of the keyboard's and a screen reader's reach together with its reason.
 */
const AddDeviceMenu: FC<{ kinds: AddDeviceKind[] }> = ({ kinds }) => {
    const { t } = useLingui();

    return (
        <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" />}>
                <PlusIcon aria-hidden="true" className="mr-1 size-4" />
                {t`Add device`}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-80">
                {kinds.map((kind) => (
                    <DropdownMenuItem
                        className={kind.off === undefined ? undefined : "opacity-60"}
                        key={kind.key}
                        onClick={() => {
                            if (kind.off === undefined) {
                                kind.onSelect();
                            } else {
                                toast.info(kind.off);
                            }
                        }}
                    >
                        <span className="flex flex-col gap-0.5">
                            <span className="font-medium">{kind.label}</span>
                            <span className="text-muted-foreground text-xs text-pretty">{kind.off ?? kind.description}</span>
                        </span>
                    </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

export default AddDeviceMenu;
