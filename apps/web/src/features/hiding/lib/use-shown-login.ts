import { useLingui } from "@lingui/react/macro";

import { useStandIn } from "./hiding";

/** Gives the name of an account on a git host as the page may show it: Azure DevOps names a person by their email address. */
export const useShownLogin = (): ((login: string) => string) => {
    const { t } = useLingui();
    const standIn = useStandIn();

    return (login) => (login.includes("@") ? standIn(login, t`Hidden email address`) : login);
};
