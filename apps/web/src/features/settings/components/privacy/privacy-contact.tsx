"use client";

import { useLingui } from "@lingui/react/macro";
import { CardContent } from "@neore/ui/components/card";
import type { FC } from "react";

import SettingsCard from "@/components/settings/settings-card";
import env from "@/lib/env";

/** Nobody is appointed as data protection officer, so this names an address and no role. The privacy policy names the same one. */
const PRIVACY_EMAIL = env.VITE_DPO_EMAIL || "security@neore.ai";

const PrivacyContact: FC = () => {
    const { t } = useLingui();

    return (
        <SettingsCard description={t`For questions about your data, your rights or this page`} title={t`Privacy contact`}>
            <CardContent>
                <p className="text-sm">
                    {t`Email:`}{" "}
                    <a className="text-primary-text hover:underline" href={`mailto:${PRIVACY_EMAIL}`}>
                        {PRIVACY_EMAIL}
                    </a>
                </p>
            </CardContent>
        </SettingsCard>
    );
};

export default PrivacyContact;
