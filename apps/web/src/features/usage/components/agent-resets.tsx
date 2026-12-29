"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { formatDate } from "@neore/ui/utils/locale-format";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import type { NativeResetOutcome } from "@/lib/native/agent-resets";
import { runAgentReset } from "@/lib/native/agent-resets";

import { useAgentResets } from "../hooks/use-agent-resets";

const MUTATION_KEY = ["usage", "use-agent-reset"];

/** The resets left in the plan of the agent `id`, with a button that uses one. Nothing for an agent without any. */
const AgentResets: FC<{ id: string }> = ({ id }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const client = useQueryClient();
    const { queryKey, resets: all } = useAgentResets();
    // Also one that was started before this tab was left and opened again.
    const isUsing = useIsMutating({ mutationKey: MUTATION_KEY }) > 0;
    // A toast: when the agent cannot say its new limits, its whole group goes, and this row with it.
    const said: Partial<Record<NativeResetOutcome, () => void>> = {
        already_used: () => toast.info(t`That reset was used already.`),
        busy: () => toast.info(t`A reset is being used right now.`),
        no_reset: () => toast.info(t`No reset is left.`),
        nothing_to_reset: () => toast.info(t`There is nothing to reset right now.`),
        used: () => toast.success(t`Your limits are cleared.`),
    };
    const reset = useMutation({
        mutationFn: () => runAgentReset(id),
        mutationKey: MUTATION_KEY,
        onError: () => toast.error(t`That did not work. No reset was used.`),
        onSettled: async () => {
            await Promise.all([client.invalidateQueries({ queryKey }), client.invalidateQueries({ queryKey: ["usage", "agent-quotas"] })]);
        },
        onSuccess: (outcome) => said[outcome]?.(),
    });
    const resets = all.find((entry) => entry.id === id);

    if (resets === undefined) {
        return null;
    }

    const { expiresAt, isOpen, left } = resets;
    /* eslint-disable-next-line no-restricted-syntax -- not a conversion to a string: a bare `plural()` compiles to the global i18n, which this app never activates */
    const notes = left === 0 ? [] : [t`${plural(left, { one: "# reset left", other: "# resets left" })}`];

    if (expiresAt !== undefined) {
        const day = formatDate(expiresAt, locale, { dateStyle: "medium" });

        notes.push(t`The next one expires on ${day}`);
    }

    return (
        <div className="border-border flex min-h-14 flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t py-3">
            <div>
                {notes.length > 0 && <p>{notes.join(" · ")}</p>}
                {isOpen && (
                    <p className="text-destructive text-xs" role="alert">
                        {t`Codex did not answer, so nobody knows yet if the reset was used. Try again to find out: a second one is not used.`}
                    </p>
                )}
            </div>
            <Button disabled={isUsing} onClick={() => reset.mutate()} size="sm" variant="outline">
                {isOpen ? t`Try again` : t`Use a reset`}
            </Button>
        </div>
    );
};

export default AgentResets;
