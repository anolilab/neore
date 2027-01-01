import { useLingui } from "@lingui/react/macro";
import { toast } from "sonner";

const ClosedTab = ({ title: shown }: { title: string | null }) => {
    const { t } = useLingui();
    const title = shown ?? t`Chat`;

    return t`Closed the tab "${title}" to make room.`;
};

const Reopen = () => {
    const { t } = useLingui();

    return t`Reopen`;
};

/**
 * Says that a full tab strip closed a busy tab, and offers it back. The store calls this, which has no Lingui instance: the words are
 * components, drawn inside the app's own provider. `title` is `null` when nothing named the chat yet.
 */
export const showEvictedTabToast = ({ id, onReopen, title }: { id: string; onReopen: () => void; title: string | null }): void => {
    toast.info(<ClosedTab title={title} />, { action: { label: <Reopen />, onClick: onReopen }, id });
};
