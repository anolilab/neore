import { useLingui } from "@lingui/react/macro";
import { cleanConnectorName } from "@neore/backend/agent/connector-state-shape";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import type { FC } from "react";

export interface UntrustedSignIn {
    authorizationServerHosts: string[];
    mcpServerHost: string;
    serverName: string;
}

interface TrustServerDialogProps {
    loading: boolean;
    onCancel: () => void;
    onConfirm: () => void;
    /** The sign-in that waits for the person's trust; `null` when none does. */
    request: UntrustedSignIn | null;
}

/** Asks before a sign-in to the person's own MCP server that happens on another site than the server's: both sites are named. */
const TrustServerDialog: FC<TrustServerDialogProps> = ({ loading, onCancel, onConfirm, request }) => {
    const { t } = useLingui();
    // The name is free text: a direction mark in it could turn the hosts beside it around.
    const serverName = cleanConnectorName(request?.serverName ?? "");
    const trustHosts = request?.authorizationServerHosts.join(", ") ?? "";

    return (
        <ConfirmDialog
            confirmLabel={t`I trust this server`}
            confirmShortcut="mod-enter"
            description={t`${serverName} (${request?.mcpServerHost ?? ""}) asks you to sign in at ${trustHosts}, which is a different site. The access you grant there will be sent to ${request?.mcpServerHost ?? ""}. Continue only if you trust this server with that account.`}
            loading={loading}
            onConfirm={onConfirm}
            onOpenChange={(open) => {
                if (!open) {
                    onCancel();
                }
            }}
            open={request !== null}
            title={t`Sign in on another site?`}
        />
    );
};

export default TrustServerDialog;
