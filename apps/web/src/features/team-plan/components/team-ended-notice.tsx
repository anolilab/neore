import { useLingui } from "@lingui/react/macro";

import { useTeamPlan } from "../hooks/use-team-plan";
import TeamLine from "./team-line";

/**
 * What an owner sees at the top of the members and organization tabs when the organization had Team and does not now: nobody is locked out and what is set keeps
 * working. Owners only: the people who cannot buy Team are not asked to. Never shown to an organization that never had it, and never while Team is not asked for here
 * (`isTeamPlan` is then true). Without a stored date it says that Team has ended, and not when.
 */
const TeamEndedNotice = ({ className }: { className?: string }) => {
    const { i18n, t } = useLingui();
    const { hadTeam, isOwner, isTeamPlan, teamEndedAt } = useTeamPlan();

    if (isTeamPlan || !hadTeam || !isOwner) {
        return null;
    }

    const date = teamEndedAt === null ? undefined : i18n.date(new Date(teamEndedAt), { dateStyle: "long" });

    return (
        <TeamLine
            actionLabel={t`Get Team again`}
            className={className}
            description={t`Everyone keeps access and your security rules keep working. You can repair, loosen or remove what is set up. You cannot invite people, add or tighten rules or see the analytics until you have Team again.`}
            title={date === undefined ? t`Team has ended` : t`Team ended on ${date}`}
        />
    );
};

export default TeamEndedNotice;
