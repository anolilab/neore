"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { useMutation } from "@tanstack/react-query";
import { useId } from "react";
import { toast } from "sonner";

import { getLocalizedError } from "@/features/auth/lib/utilities";
import { useCRPC } from "@/lib/lunora/crpc";

/** The owner's choice of what the organization's other members may do with the rule files. Changing them stays the owner's. */
const RuleFileAccess = ({ access, onChanged, projectId }: { access: "suggest" | "view"; onChanged: () => void; projectId: string }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const labelId = useId();
    const { isPending, mutateAsync } = useMutation(crpc.projects.functions.setRuleFileOrgAccess.mutationOptions());
    const items = { suggest: t`Can suggest changes`, view: t`View only` };

    const change = async (next: "suggest" | "view") => {
        try {
            await mutateAsync({ access: next, projectId: projectId as Id<"projects"> });
            onChanged();
        } catch (error) {
            toast.error(getLocalizedError({ error, t }));
        }
    };

    return (
        <div className="space-y-2">
            <Label id={labelId}>{t`Members of the organization`}</Label>
            <Select disabled={isPending} items={items} onValueChange={async (value) => await change(value === "suggest" ? "suggest" : "view")} value={access}>
                <SelectTrigger aria-labelledby={labelId}>
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    <SelectItem value="view">{items.view}</SelectItem>
                    <SelectItem value="suggest">{items.suggest}</SelectItem>
                </SelectContent>
            </Select>
        </div>
    );
};

export default RuleFileAccess;
