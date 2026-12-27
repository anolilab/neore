"use client";

import { useLingui } from "@lingui/react/macro";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import cn from "@neore/ui/utils/cn";
import { CaretDownIcon, FolderOpenIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import ComposerChip from "@/features/chat/thread/composer-chip";
import type { NativeOpenTarget } from "@/lib/native/bridge";
import { listOpenTargets, openFolder } from "@/lib/native/bridge";
import { useNativeCapability } from "@/lib/native/use-native-capability";

/** The shell's id for the file manager (`apps/desktop/src/open-targets.ts`). */
const FILES_TARGET = "files";

interface HostFolderChipProps {
    /** The backend's id of the computer the session runs on. */
    deviceId?: string;
    /** The session's folder id: the shell finds the path itself. */
    folderId?: string;
    folderLabel: string;
}

/**
 * The folder of a host thread. Plain text, as ever, in a browser, on a phone, in an older shell, and for a folder the shell cannot offer;
 * in the desktop shell, a small menu of what the shell lists for that computer: the file manager and the installed editors for this
 * computer's own session, and only the editors with a remote mode for a paired server. The page sends ids only (`openFolder`): it
 * never holds a path.
 */
const HostFolderChip: FC<HostFolderChipProps> = ({ deviceId, folderId, folderLabel }) => {
    const { t } = useLingui();
    const capable = useNativeCapability("open-folder");
    // The list belongs to the computer it was read for: a thread switch never shows the previous session's menu.
    const [loaded, setLoaded] = useState<{ deviceId: string; list: NativeOpenTarget[] } | undefined>(undefined);
    const targets = loaded !== undefined && loaded.deviceId === deviceId ? loaded.list : [];

    // The shell answers `[]` for a computer it cannot open a folder on (not this one, and not a paired server), which keeps the plain chip.
    useEffect(() => {
        if (!capable || deviceId === undefined || folderId === undefined) {
            return undefined;
        }

        let current = true;
        const load = async (): Promise<void> => {
            const list = await listOpenTargets(deviceId);

            if (current) {
                setLoaded({ deviceId, list });
            }
        };

        void load();

        return () => {
            current = false;
        };
    }, [capable, deviceId, folderId]);

    if (!capable || deviceId === undefined || folderId === undefined || targets.length === 0) {
        return (
            <ComposerChip>
                <FolderOpenIcon aria-hidden="true" className="size-3 shrink-0" />
                <span className="sr-only">{t`Folder`}</span>
                <span className="truncate font-mono">{folderLabel}</span>
            </ComposerChip>
        );
    }

    const sentences = {
        "editor-missing": t`That editor is not installed`,
        failed: t`Neore could not open it`,
        "folder-gone": t`That folder is not there any more`,
    };

    const open = async (target: string): Promise<void> => {
        if (deviceId === undefined || folderId === undefined) {
            return;
        }

        try {
            const result = await openFolder({ deviceId, folderId, target });

            if (result === false) {
                toast.error(sentences.failed);
            } else if (!result.ok) {
                toast.error(sentences[result.reason]);
            }

            // The last pick moves to the top of the list.
            setLoaded({ deviceId, list: await listOpenTargets(deviceId) });
        } catch {
            toast.error(sentences.failed);
        }
    };

    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <button
                        aria-label={t`Open folder ${folderLabel}`}
                        className={cn(
                            "bg-surface-row-active text-muted-foreground inline-flex h-[22px] max-w-full cursor-pointer items-center gap-1.5 rounded-full px-2 text-xs",
                            "hover:text-foreground focus-visible:ring-ring outline-none focus-visible:ring-2",
                        )}
                        type="button"
                    >
                        <FolderOpenIcon aria-hidden="true" className="size-3 shrink-0" />
                        <span className="truncate font-mono">{folderLabel}</span>
                        <CaretDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                    </button>
                }
            />
            <DropdownMenuContent align="start" side="top">
                {targets.map((target) => (
                    <DropdownMenuItem
                        key={target.id}
                        onClick={() => {
                            void open(target.id);
                        }}
                    >
                        {target.id === FILES_TARGET ? t`File manager` : target.label}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

export default HostFolderChip;
