import type { FC } from "react";
import { lazy, Suspense } from "react";

import { useSession } from "@/features/auth/hooks/session-user-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import useFeedbackStore from "@/features/feedback/stores/feedback-store";

// Loaded on first open: the dialog pulls in the uploader and the image downscaler.
const SendFeedbackDialog = lazy(() => import("@/features/feedback/components/send-feedback-dialog"));

const OpenedFeedback: FC = () => {
    const { authClient } = useAuth();
    const { data: sessionData } = useSession(authClient);
    const { isOpen, setOpen } = useFeedbackStore();

    return (
        <Suspense fallback={null}>
            {/* Another account starts with an empty form. */}
            <SendFeedbackDialog key={sessionData?.user.id} onOpenChange={setOpen} open={isOpen} />
        </Suspense>
    );
};

/** The one "Send feedback" dialog, mounted at the root: a page can show two account menus, and both open the same draft. */
const FeedbackHost: FC = () => {
    const hasOpened = useFeedbackStore((state) => state.hasOpened);

    return hasOpened ? <OpenedFeedback /> : null;
};

export default FeedbackHost;
