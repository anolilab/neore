import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { SESSION_MAX_HOURS } from "@neore/backend/organization-security/session-length";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Textarea } from "@neore/ui/components/textarea";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import { useOpenSettings } from "@/components/settings/settings-link";
import SettingsRow from "@/components/settings/settings-row";
import { useCRPC } from "@/lib/lunora/crpc";

import type { LimitRefusal } from "../hooks/use-access-limits";
import { useAccessLimits } from "../hooks/use-access-limits";
import type { OwnedOrganizationSecurity } from "../hooks/use-organization-security";
import { useOwnedOrganizationSecurity } from "../hooks/use-organization-security";

const NO_LIMIT = "none";

const SEPARATORS = /[\s,;]+/u;

const entriesOf = (text: string): string[] => text.split(SEPARATORS).filter((entry) => entry !== "");

/** What an owner adds for the place they are at: an IPv6 address changes by itself within its connection's own /64. */
const rangeOfPlace = (address: string): string => (address.includes(":") ? `${address}/64` : address);

const RefusalMessage = ({ refusal }: { refusal: LimitRefusal }) => {
    const { t } = useLingui();

    const words = (): string => {
        switch (refusal.kind) {
            case "entry": {
                return t`${refusal.entry} is not a public IP address or range. Private addresses such as 192.168.0.0/16 never reach Neore: enter the address your network has on the internet.`;
            }
            case "ip_address": {
                return t`You are not at one of these addresses yourself, so the list would lock you out. Add the address you are at now.`;
            }
            case "second_factor": {
                return t`With a wrong list you could not get back in. Turn two-factor on first, or sign in with a passkey that checks your face, finger or PIN.`;
            }
            default: {
                return t`You signed in longer ago than that, so your own sign-in would end now. Sign out, sign in again and set it then.`;
            }
        }
    };

    return (
        <Alert variant="destructive">
            <AlertDescription>{words()}</AlertDescription>
        </Alert>
    );
};

const OwnedAccessLimitsCard = ({
    className,
    classNames,
    security,
}: Pick<SettingsCardProperties, "className" | "classNames"> & { security: OwnedOrganizationSecurity }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const id = useId();
    const openSettings = useOpenSettings();
    const { ipRanges, sessionMaxHours } = security.rules;
    const { data: standing } = useQuery(crpc.organization_security.functions.getMySignInStanding.queryOptions({}, { live: false }));
    const { isSaving, refusal, save, setRefusal } = useAccessLimits(security);
    const [draft, setDraft] = useState<string>();
    const [asks, setAsks] = useState<{ hours: number } | { ranges: string[] }>();

    const text = draft ?? ipRanges.join("\n");
    const entries = entriesOf(text);
    const isChanged = entries.join("\n") !== ipRanges.join("\n");
    const place = standing?.address;

    /* eslint-disable no-restricted-syntax -- not a conversion to a string: a bare `plural()` compiles to the global i18n, which this app never activates */
    const hoursLabel = (hours: number): string =>
        hours < 24 ? t`${plural(hours, { one: "# hour", other: "# hours" })}` : t`${plural(hours / 24, { one: "# day", other: "# days" })}`;
    /* eslint-enable no-restricted-syntax */
    const lengths: Record<string, string> = {
        [NO_LIMIT]: t`As long as it is used`,
        ...Object.fromEntries(SESSION_MAX_HOURS.map((hours) => [String(hours), hoursLabel(hours)])),
    };

    const saveLength = async (hours: number | null) => {
        await save(
            { sessionMaxHours: hours },
            hours === null ? t`Sign-ins last as long as they are used` : t`Members now sign in again after ${hoursLabel(hours)}`,
        );
        setAsks(undefined);
    };
    const saveRanges = async (ranges: string[]) => {
        if (await save({ ipRanges: ranges }, ranges.length === 0 ? t`Members can work from anywhere` : t`Members can now work only from these addresses`)) {
            setDraft(undefined);
        }

        setAsks(undefined);
    };

    return (
        <SettingsCard
            className={className}
            classNames={classNames}
            description={t`Applies to every member's whole account, on the web and in the apps.`}
            title={t`Session length and network`}
        >
            <CardContent>
                <SettingsRow
                    control={
                        <Select
                            disabled={isSaving}
                            items={lengths}
                            onValueChange={(value) => {
                                const hours = value === NO_LIMIT ? null : Number(value);

                                setRefusal(undefined);

                                // A longer one ends nobody's sign-in.
                                if (hours === null || (sessionMaxHours !== null && hours >= sessionMaxHours)) {
                                    void saveLength(hours);
                                } else {
                                    setAsks({ hours });
                                }
                            }}
                            value={sessionMaxHours === null ? NO_LIMIT : String(sessionMaxHours)}
                        >
                            <SelectTrigger aria-describedby={`${id}-length-help`} className="w-fit" id={`${id}-length`}>
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {[NO_LIMIT, ...SESSION_MAX_HOURS.map(String)].map((value) => (
                                    <SelectItem key={value} value={value}>
                                        {lengths[value]}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    }
                    description={t`How long after signing in a member has to sign in again, on every device and app. API keys and paired computers go on.`}
                    descriptionId={`${id}-length-help`}
                    htmlFor={`${id}-length`}
                    title={t`Sign in again after`}
                >
                    {refusal?.kind === "session_expired" && <RefusalMessage refusal={refusal} />}
                </SettingsRow>
                <SettingsRow
                    description={t`Public IP addresses or ranges, one per line, such as 203.0.113.0/24. Requests from anywhere else are refused, also with API keys and from paired computers. Leave it empty to allow every address.`}
                    descriptionId={`${id}-ranges-help`}
                    htmlFor={`${id}-ranges`}
                    title={t`Allowed IP addresses`}
                >
                    <div className="flex flex-col gap-3">
                        <Textarea
                            aria-describedby={`${id}-ranges-help`}
                            aria-invalid={refusal !== undefined && refusal.kind !== "session_expired"}
                            autoCapitalize="none"
                            autoComplete="off"
                            className="font-mono text-sm"
                            disabled={isSaving}
                            id={`${id}-ranges`}
                            onChange={(event) => {
                                setDraft(event.target.value);
                                setRefusal(undefined);
                            }}
                            rows={4}
                            spellCheck={false}
                            value={text}
                        />
                        {refusal && refusal.kind !== "session_expired" && <RefusalMessage refusal={refusal} />}
                        {refusal?.kind === "second_factor" && (
                            <Button className="self-start" onClick={() => openSettings("auth-security")} size="sm" variant="outline">
                                {t`Open security settings`}
                            </Button>
                        )}
                        {place && (
                            <p className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                                <span>{t`You are at ${place} now.`}</span>
                                <Button
                                    disabled={isSaving || entries.includes(rangeOfPlace(place))}
                                    onClick={() => {
                                        setDraft([...entries, rangeOfPlace(place)].join("\n"));
                                        setRefusal(undefined);
                                    }}
                                    size="sm"
                                    variant="outline"
                                >
                                    {t`Add this address`}
                                </Button>
                            </p>
                        )}
                        <p className="text-muted-foreground max-w-2xl text-xs text-pretty">
                            {t`If the list is wrong one day, an owner can still get in from anywhere for an hour with a two-factor code or a passkey. So you need one of them on your own account first.`}
                        </p>
                        <div className="flex gap-2">
                            <Button
                                disabled={!isChanged || isSaving}
                                onClick={() => {
                                    if (entries.length === 0) {
                                        void saveRanges([]);
                                    } else {
                                        setAsks({ ranges: entries });
                                    }
                                }}
                                size="sm"
                            >
                                {t`Save addresses`}
                            </Button>
                            {isChanged && (
                                <Button
                                    disabled={isSaving}
                                    onClick={() => {
                                        setDraft(undefined);
                                        setRefusal(undefined);
                                    }}
                                    size="sm"
                                    variant="ghost"
                                >
                                    {t`Discard`}
                                </Button>
                            )}
                        </div>
                    </div>
                </SettingsRow>
            </CardContent>
            <ConfirmDialog
                confirmLabel={t`Limit sign-ins`}
                description={t`Members who signed in longer ago have to sign in again right away. Work they have running goes on.`}
                loading={isSaving}
                onConfirm={async () => {
                    if (asks && "hours" in asks) {
                        await saveLength(asks.hours);
                    }
                }}
                onOpenChange={() => setAsks(undefined)}
                open={asks !== undefined && "hours" in asks}
                title={t`Make members sign in again?`}
            />
            <ConfirmDialog
                confirmLabel={t`Limit addresses`}
                description={t`Members who are somewhere else are stopped right away, and so are their API keys and paired computers there. The phone app and the browser extension sign them out.`}
                loading={isSaving}
                onConfirm={async () => {
                    if (asks && "ranges" in asks) {
                        await saveRanges(asks.ranges);
                    }
                }}
                onOpenChange={() => setAsks(undefined)}
                open={asks !== undefined && "ranges" in asks}
                title={t`Allow only these addresses?`}
            />
        </SettingsCard>
    );
};

/** How long a member's sign-in lasts, and the networks they may work from. For the organization's owner, and only where the feature is open or a limit is set. */
const AccessLimitsCard = ({ className, classNames }: SettingsCardProperties) => {
    const security = useOwnedOrganizationSecurity();
    const isSet = security !== undefined && (security.rules.sessionMaxHours !== null || security.rules.isAddressLimited);

    // A limit that is set stays in reach when the feature is taken away, so the owner can end it.
    // Without Team a limit that is not set is offered in the Security card instead (`security-card.tsx`).
    if (!security || !(isSet || (security.features?.accessLimits === true && security.rules.isTeamPlan !== false))) {
        return null;
    }

    // Another organization's draft is not this one's.
    return <OwnedAccessLimitsCard className={className} classNames={classNames} key={security.organizationId} security={security} />;
};

export default AccessLimitsCard;
