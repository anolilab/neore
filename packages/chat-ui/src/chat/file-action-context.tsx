import type { ReactNode } from "react";
import { createContext, use } from "react";

export interface FileActionProps {
    className?: string;
    /** The file's name, when the message knows it. */
    filename?: string;
    /** Show the action's text beside its icon, where it stands on a line of its own. */
    showLabel?: boolean;
    url: string;
}

export type RenderFileAction = (props: FileActionProps) => ReactNode;

/**
 * An extra action on each file and image of a message, provided by an app that has one to offer (the desktop app's "Copy
 * file"). Without a provider, or with `null`, nothing is added to the markup. The action renders nothing for a URL it
 * cannot act on.
 */
export const FileActionContext = createContext<RenderFileAction | null>(null);

export const useFileAction = (): RenderFileAction | null => use(FileActionContext);
