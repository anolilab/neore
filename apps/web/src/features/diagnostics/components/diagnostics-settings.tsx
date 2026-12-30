import { useLingui } from "@lingui/react/macro";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import type { FC } from "react";
import { useState } from "react";

import SettingsCard from "@/components/settings/settings-card";

import CopyReport from "./copy-report";
import UsageNow from "./usage-now";
import type { PastView } from "./usage-past";
import UsagePast, { slowKey } from "./usage-past";

/** What slows this computer down: which chat uses how much now, and when it was slow in the past week. */
const DiagnosticsSettings: FC = () => {
    const { t } = useLingui();
    const [tab, setTab] = useState("now");
    const [view, setView] = useState<PastView>({ period: "day" });

    return (
        <SettingsCard description={t`Which chat slows this computer down, and when it was slow`} title={t`Diagnostics`}>
            <Tabs className="gap-5 py-4" onValueChange={(value) => setTab(String(value))} value={tab}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <TabsList>
                        <TabsTrigger value="now">{t`Now`}</TabsTrigger>
                        <TabsTrigger value="history">{t`History`}</TabsTrigger>
                    </TabsList>
                    <CopyReport />
                </div>
                <TabsContent value="now">
                    <UsageNow
                        onOpen={(slow) => {
                            setView({ isFocused: true, period: "week", slow: slowKey(slow) });
                            setTab("history");
                        }}
                    />
                </TabsContent>
                <TabsContent value="history">
                    <UsagePast onView={setView} view={view} />
                </TabsContent>
            </Tabs>
        </SettingsCard>
    );
};

export default DiagnosticsSettings;
