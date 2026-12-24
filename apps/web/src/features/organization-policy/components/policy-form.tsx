import { useLingui } from "@lingui/react/macro";
import type { ManagedSettingKey, OrganizationPolicy } from "@neore/backend/auth/organization-policy";
import { policyProviderIds } from "@neore/backend/auth/organization-policy";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Switch } from "@neore/ui/components/switch";
import { Textarea } from "@neore/ui/components/textarea";
import type { FC } from "react";
import { useId, useState } from "react";

import SettingsRow from "@/components/settings/settings-row";

import type { SettingRule } from "../lib/policy-draft";
import { idsFromText, settingRuleOf, withAllowed, withKey, withSettingRule } from "../lib/policy-draft";

interface PolicyFormProperties {
    disabled: boolean;
    onChange: (policy: OrganizationPolicy) => void;
    policy: OrganizationPolicy;
}

interface ChoiceRowProperties<Value extends string> {
    choices: ReadonlyArray<{ label: string; value: Value }>;
    description: string;
    disabled: boolean;
    onChoose: (value: Value) => void;
    title: string;
    value: Value;
}

const ChoiceRow = <Value extends string>({ choices, description, disabled, onChoose, title, value }: ChoiceRowProperties<Value>) => {
    const id = useId();
    const descriptionId = `${id}-description`;
    const items = Object.fromEntries(choices.map((choice) => [choice.value, choice.label]));

    return (
        <SettingsRow
            control={
                <Select
                    disabled={disabled}
                    items={items}
                    onValueChange={(next: Value | null) => {
                        if (next !== null) {
                            onChoose(next);
                        }
                    }}
                    value={value}
                >
                    <SelectTrigger aria-describedby={descriptionId} id={id}>
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {choices.map((choice) => (
                            <SelectItem key={choice.value} value={choice.value}>
                                {choice.label}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            }
            description={description}
            descriptionId={descriptionId}
            htmlFor={id}
            title={title}
        />
    );
};

interface ModelsFieldProperties {
    describedBy: string;
    disabled: boolean;
    id: string;
    models: ReadonlyArray<string>;
    onChange: (models: string[]) => void;
}

/** Keeps the person's own text while they type (a blank line, a space), which the list of ids does not hold. */
const ModelsField: FC<ModelsFieldProperties> = ({ describedBy, disabled, id, models, onChange }) => {
    const [text, setText] = useState(models.join("\n"));

    // Changed elsewhere: in the document, by a loaded file or a newer policy.
    if (idsFromText(text).join("\n") !== models.join("\n")) {
        setText(models.join("\n"));
    }

    return (
        <Textarea
            aria-describedby={describedBy}
            className="font-mono text-xs"
            disabled={disabled}
            id={id}
            onChange={(event) => {
                setText(event.target.value);
                onChange(idsFromText(event.target.value));
            }}
            rows={4}
            spellCheck={false}
            value={text}
        />
    );
};

/** Every key of the policy document as a control. A control left at its first choice writes nothing into the document. */
const PolicyForm: FC<PolicyFormProperties> = ({ disabled, onChange, policy }) => {
    const { t } = useLingui();
    const id = useId();
    const membersDecide = t`Members decide`;

    const settingTitles: Record<ManagedSettingKey, string> = {
        autoApproveLowRisk: t`Quick check that approves low-risk tool calls`,
        dailyBriefEnabled: t`Daily Brief`,
        memoryEnabled: t`Memory`,
        resumeInterruptedRuns: t`Resume interrupted replies`,
        sensitiveTermsInMedia: t`Hide sensitive terms in image, video and audio prompts`,
        threadSummariesEnabled: t`Summaries of long chats`,
    };
    const rules: ReadonlyArray<{ label: string; value: SettingRule }> = [
        { label: membersDecide, value: "unset" },
        { label: t`On unless a member turns it off`, value: "default-on" },
        { label: t`Off unless a member turns it on`, value: "default-off" },
        { label: t`Always on`, value: "locked-on" },
        { label: t`Always off`, value: "locked-off" },
    ];
    const models = policy.models?.allowed ?? [];
    const providers = policy.providers?.allowed ?? [];

    return (
        <div>
            <SettingsRow
                control={
                    <Switch
                        aria-describedby={`${id}-telemetry-description`}
                        checked={policy.telemetry !== "off"}
                        disabled={disabled}
                        id={`${id}-telemetry`}
                        onCheckedChange={(checked) => {
                            onChange(withKey(policy, "telemetry", checked ? undefined : "off"));
                        }}
                    />
                }
                description={t`On: each member's own privacy choice decides. Off: the apps send no usage events, recordings or crash reports about members, whatever they chose.`}
                descriptionId={`${id}-telemetry-description`}
                htmlFor={`${id}-telemetry`}
                title={t`Telemetry`}
            />

            <ChoiceRow
                choices={[
                    { label: membersDecide, value: "auto" },
                    { label: t`Ask before every tool`, value: "ask" },
                    { label: t`No tools`, value: "off" },
                ]}
                description={t`The most a tool may do in this organization's chats, tasks and triggers. Below the first choice, unattended runs get no tools.`}
                disabled={disabled}
                onChoose={(cap) => {
                    onChange(withKey(policy, "permissionCap", cap === "auto" ? undefined : cap));
                }}
                title={t`Tool permissions`}
                value={policy.permissionCap ?? "auto"}
            />

            <ChoiceRow
                choices={[
                    { label: membersDecide, value: "none" },
                    { label: t`Auto at most`, value: "auto" },
                    { label: t`Supervised only`, value: "supervised" },
                ]}
                description={t`The broadest permission mode a member's chat may use. Supervised only also stops coding agents that approve their own steps.`}
                disabled={disabled}
                onChoose={(mode) => {
                    onChange(withKey(policy, "maxThreadMode", mode === "none" ? undefined : mode));
                }}
                title={t`Chat permission mode`}
                value={policy.maxThreadMode ?? "none"}
            />

            {(Object.keys(settingTitles) as ManagedSettingKey[]).map((key) => (
                <ChoiceRow
                    choices={rules}
                    description={
                        key === "dailyBriefEnabled"
                            ? t`The brief is each member's own, across organizations. The policy never switches it on or off: a fixed value only keeps members from changing theirs while they work here.`
                            : t`Applies to members' chats and runs in this organization.`
                    }
                    disabled={disabled}
                    key={key}
                    onChoose={(rule) => {
                        onChange(withSettingRule(policy, key, rule));
                    }}
                    title={settingTitles[key]}
                    value={settingRuleOf(policy, key)}
                />
            ))}

            <SettingsRow
                description={t`One model id per line. Leave it empty to allow every model. With a list, members' own endpoints and coding agents are refused; add bge-m3 to keep search by meaning.`}
                descriptionId={`${id}-models-description`}
                htmlFor={`${id}-models`}
                title={t`Allowed models`}
            >
                <ModelsField
                    describedBy={`${id}-models-description`}
                    disabled={disabled}
                    id={`${id}-models`}
                    models={models}
                    onChange={(ids) => {
                        onChange(withAllowed(policy, "models", ids));
                    }}
                />
            </SettingsRow>

            <SettingsRow
                description={t`Choose none to allow every provider. Claude models are served through openrouter; search by meaning needs cloudflare.`}
                descriptionId={`${id}-providers-description`}
                title={t`Allowed providers`}
                titleId={`${id}-providers`}
            >
                <div
                    aria-describedby={`${id}-providers-description`}
                    aria-labelledby={`${id}-providers`}
                    className="flex flex-wrap gap-x-5 gap-y-2"
                    role="group"
                >
                    {policyProviderIds().map((provider) => (
                        <div className="flex min-h-6 items-center gap-2" key={provider}>
                            <Checkbox
                                checked={providers.includes(provider)}
                                disabled={disabled}
                                id={`${id}-provider-${provider}`}
                                onCheckedChange={(checked) => {
                                    onChange(
                                        withAllowed(policy, "providers", checked ? [...providers, provider] : providers.filter((other) => other !== provider)),
                                    );
                                }}
                            />
                            <Label className="font-mono text-xs" htmlFor={`${id}-provider-${provider}`}>
                                {provider}
                            </Label>
                        </div>
                    ))}
                </div>
            </SettingsRow>
        </div>
    );
};

export default PolicyForm;
