import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useCRPC } from "@/lib/lunora/crpc";

import HistoryList from "./history-list";

/** The project settings' history, for the project's owner alone. Nothing is read until it is asked for. */
const ProjectSharingHistory = ({ projectId }: { projectId: string }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const headingId = useId();
    const [open, setOpen] = useState(false);
    const userId = useAuthSession().data?.user.id;
    // The dialog receives `_id` as a plain `string`; it is always an id the backend returned for a `projects` row.
    const { data: project } = useQuery(crpc.projects.functions.getProject.queryOptions(userId ? { projectId: projectId as Id<"projects"> } : skipToken));

    if (userId === undefined || project?.userId !== userId) {
        return null;
    }

    return (
        <section aria-labelledby={headingId} className="border-border/50 space-y-3 border-t pt-5">
            <div className="space-y-1">
                <h3 className="text-sm font-medium" id={headingId}>
                    {t`Sharing history`}
                </h3>
                <p className="text-muted-foreground text-xs">{t`Access changes and suggestions for this project's rule files, kept for 12 months.`}</p>
            </div>
            <Button aria-expanded={open} onClick={() => setOpen((shown) => !shown)} size="sm" type="button" variant="outline">
                {open ? t`Hide history` : t`Show history`}
            </Button>
            {open && <HistoryList scope={{ projectId, view: "project" }} showItem={false} />}
        </section>
    );
};

export default ProjectSharingHistory;
