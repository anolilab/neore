"use client";

import { useLingui } from "@lingui/react/macro";
import { MonitorIcon, RobotIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import ComposerChip from "@/features/chat/thread/composer-chip";

import HostFolderChip from "./host-folder-chip";

interface HostContextRowProps {
    /** The coding agent's name. */
    agentLabel: string;
    /** The backend's id of the computer, for the folder's menu in the desktop shell. Without it the folder is plain text. */
    deviceId?: string;
    /** The computer's name; `undefined` while the device list loads, `null` once it is read and the computer is not in it. */
    deviceName: string | null | undefined;
    /** The session's folder id, for the folder's menu in the desktop shell. Without it the folder is plain text. */
    folderId?: string;
    folderLabel: string;
}

/**
 * Where the coding agent works, under the message box: the computer, the folder and the agent. It states what the thread's Context
 * panel shows, next to the box a person types in. It leaves out the computer until the device list has answered. In the desktop shell
 * the folder of a session on this computer opens in the file manager or an editor, and one on a paired server in an editor's remote
 * mode (`HostFolderChip`).
 */
const HostContextRow: FC<HostContextRowProps> = ({ agentLabel, deviceId, deviceName, folderId, folderLabel }) => {
    const { t } = useLingui();

    return (
        <div aria-label={t`Context`} className="flex flex-wrap items-center gap-1.5" role="group">
            {deviceName !== undefined && (
                <ComposerChip>
                    <MonitorIcon aria-hidden="true" className="size-3 shrink-0" />
                    <span className="sr-only">{t`Computer`}</span>
                    <span className="truncate">{deviceName ?? t`Device removed`}</span>
                </ComposerChip>
            )}
            <HostFolderChip deviceId={deviceId} folderId={folderId} folderLabel={folderLabel} />
            <ComposerChip>
                <RobotIcon aria-hidden="true" className="size-3 shrink-0" />
                <span className="sr-only">{t`Agent`}</span>
                <span className="truncate">{agentLabel}</span>
            </ComposerChip>
        </div>
    );
};

export default HostContextRow;
