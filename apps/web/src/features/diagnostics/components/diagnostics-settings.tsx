import { useLingui } from "@lingui/react/macro";
import { Skeleton } from "@neore/ui/components/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import type { FC } from "react";
import { useMemo, useState } from "react";

import SettingsCard from "@/components/settings/settings-card";

import { UsageComputerContext, useUsageComputers } from "../hooks/use-usage-computers";
import ComputerSelect from "./computer-select";
import CopyReport from "./copy-report";
import UsageNow from "./usage-now";
import type { PastView } from "./usage-past";
import UsagePast, { slowKey } from "./usage-past";

/** The two views of one computer. */
const Views: FC = () => {
    const { t } = useLingui();
    const [tab, setTab] = useState("now");
    const [view, setView] = useState<PastView>({ period: "day" });

    return (
        <Tabs className="gap-5" onValueChange={(value) => setTab(String(value))} value={tab}>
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
    );
};

/** What slows a computer of the person down: which chat uses how much now, and when it was slow in the past week. */
const DiagnosticsSettings: FC = () => {
    const { t } = useLingui();
    const { computers, hasFailed, servers } = useUsageComputers();
    const [picked, setPicked] = useState<string>();
    const computer = useMemo(() => computers?.find(({ key }) => key === picked) ?? computers?.[0], [computers, picked]);

    // The one that is shown stays: the order of the list follows the heartbeats, and a Stop must not turn to another computer.
    if (computer !== undefined && computer.key !== picked) {
        setPicked(computer.key);
    }

    return (
        <SettingsCard description={t`Which chat slows this computer down, and when it was slow`} title={t`Diagnostics`}>
            <div className="space-y-4 py-4">
                {hasFailed && (
                    <p className="text-destructive text-sm" role="alert">
                        {t`Your computers could not be loaded.`}
                    </p>
                )}
                {computers === undefined && !hasFailed && <Skeleton aria-hidden="true" className="h-8 w-64" />}
                {computers?.length === 0 && <p className="text-muted-foreground text-sm">{t`None of your computers is paired with Neore yet.`}</p>}
                {computer !== undefined && computers !== undefined && (
                    <>
                        {(computers.length + servers.length > 1 || !computer.isHere) && (
                            <ComputerSelect computers={computers} onPick={setPicked} picked={computer.key} servers={servers} />
                        )}
                        <UsageComputerContext value={computer}>
                            <Views key={computer.key} />
                        </UsageComputerContext>
                    </>
                )}
            </div>
        </SettingsCard>
    );
};

export default DiagnosticsSettings;
