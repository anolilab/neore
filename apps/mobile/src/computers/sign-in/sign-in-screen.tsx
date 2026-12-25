import type { SignInUnavailableReason } from "@neore/client-runtime";
import { agentSignInEndReason, isDeviceOnline, signInAgentRow, signInAvailability } from "@neore/client-runtime";
import { Stack } from "expo-router";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Share, Text, View } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { fill } from "@/chat/collections/text";
import { useIsAppActive } from "@/chat/use-app-active";
import { COLORS } from "@/lib/colors";
import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import type { Computer } from "../api";
import { readComputers } from "../api";
import type { AgentAuth } from "./api";
import { openSignInLink } from "./open-link";
import type { SignInText } from "./text";
import { signInText } from "./text";
import { useAgentAuth } from "./use-agent-auth";

/** A computer counts as online for 75 s after its heartbeat, so the list is read well within that. */
const REFRESH_MS = 15_000;

type AgentView = AgentAuth["agents"][number];
type Attempt = AgentAuth["attempts"][number];

/** The computers whose agents can be signed in from here: the person's own desktops with an agent approved (a server signs its agents in on itself). */
const signInComputers = (computers: ReadonlyArray<Computer>): Computer[] =>
    computers.filter((computer) => computer.transport === undefined && computer.viaDeviceId === undefined && (computer.acpOffers?.length ?? 0) > 0);

const BUTTON = { alignItems: "center", borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, justifyContent: "center", minHeight: 44, paddingHorizontal: 12 } as const;

const ActionButton = ({ accessibilityLabel, disabled, label, onPress }: { accessibilityLabel?: string; disabled: boolean; label: string; onPress: () => void }) => (
    <Pressable
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={onPress}
        style={{ ...BUTTON, opacity: disabled ? 0.5 : 1 }}
    >
        <Text>{label}</Text>
    </Pressable>
);

const stateWords = (state: AgentView["state"], text: SignInText): string => {
    switch (state) {
        case "signed_in": {
            return text.signedIn;
        }
        case "signed_out": {
            return text.signedOut;
        }
        case "unknown": {
            return text.unknown;
        }
        default: {
            return text.notChecked;
        }
    }
};

const unavailableWords = (reason: SignInUnavailableReason, device: string, text: SignInText): string => {
    if (reason === "no_methods") {
        return fill(text.noMethods, { device });
    }

    return fill(reason === "update" ? text.update : text.noSwitch, { device });
};

/** The page's link (host first, the whole address only in the button's accessibility label) and the agent's own words, shown whole as text. */
const PendingSignIn = ({
    busy,
    disabled,
    onCancel,
    pending,
    text,
}: {
    busy: boolean;
    disabled: boolean;
    onCancel: () => void;
    pending: NonNullable<ReturnType<typeof signInAgentRow>["pending"]>;
    text: SignInText;
}) => {
    const [openFailed, setOpenFailed] = useState(false);
    const { link, message } = pending;
    const open = async () => {
        if (link !== undefined) {
            setOpenFailed(await openSignInLink(link.href) === "failed");
        }
    };

    return (
        <View accessibilityLiveRegion="polite" style={{ gap: 8 }}>
            {pending.state === "starting" ? <Text>{text.starting}</Text> : null}
            {link === undefined && pending.state === "waiting" ? <Text>{text.waitingForLink}</Text> : null}
            {link === undefined
                ? null
                : (
                <>
                    <Text>{fill(text.opensHost, { host: link.host })}</Text>
                    <ActionButton accessibilityLabel={`${text.openLink}: ${link.href}`} disabled={false} label={text.openLink} onPress={() => settleQuietly(open())} />
                </>
                )}
            {openFailed ? <Text accessibilityRole="alert" style={{ color: COLORS.error }}>{text.openFailed}</Text> : null}
            {message === undefined
                ? null
                : (
                <View style={{ gap: 8 }}>
                    <Text selectable>{message}</Text>
                    <ActionButton
                        disabled={false}
                        label={text.copy}
                        onPress={() => settleQuietly(withCatch(async () => await Share.share({ message }), () => undefined))}
                    />
                </View>
                )}
            <ActionButton disabled={busy || disabled} label={text.cancel} onPress={onCancel} />
        </View>
    );
};

const AgentRow = ({
    actions,
    agent,
    attempt,
    busy,
    device,
    disabled,
    text,
}: {
    actions: ReturnType<typeof useAgentAuth>["actions"];
    agent: AgentView;
    attempt: Attempt | undefined;
    busy: boolean;
    device: string;
    disabled: boolean;
    text: SignInText;
}) => {
    const row = signInAgentRow(agent, attempt);
    const idle = busy || disabled;
    const endReason = row.ended === undefined ? undefined : agentSignInEndReason(row.ended.reason);

    return (
        <View style={{ gap: 8 }}>
            <Text style={{ fontWeight: "600" }}>
                {`${agent.agentLabel}: ${stateWords(agent.state, text)}`}
            </Text>
            {agent.problem === undefined ? null : <Text style={{ fontSize: 12 }}>{text.end[agentSignInEndReason(agent.problem) ?? "failed"]}</Text>}
            {row.pending === undefined
                ? null
                : (
                <PendingSignIn busy={busy} disabled={disabled} onCancel={() => actions.cancel(agent.agentKey)} pending={row.pending} text={text} />
                )}
            {row.ended === undefined ? null : <Text accessibilityLiveRegion="polite">{text.end[endReason ?? "failed"]}</Text>}
            {row.showCheck
                ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    <ActionButton disabled={idle} label={text.check} onPress={() => actions.check(agent.agentKey)} />
                    {row.signInMethods.map((method) => (
                        <ActionButton
                            disabled={idle}
                            key={method.id}
                            label={fill(text.signInWith, { method: method.name })}
                            onPress={() => actions.start(agent.agentKey, method.id)}
                        />
                    ))}
                    {row.showSignOut ? <ActionButton disabled={idle} label={text.signOut} onPress={() => actions.signOut(agent.agentKey)} /> : null}
                </View>
                )
                : null}
            {row.finishOnComputer ? <Text style={{ fontSize: 12 }}>{unavailableWords("no_methods", device, text)}</Text> : null}
        </View>
    );
};

const ComputerBlock = ({ computer, now, text }: { computer: Computer; now: number; text: SignInText }) => {
    // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
    const deviceId = computer._id;
    const { actions, busy, data, failure, hasFailedRead } = useAgentAuth(deviceId);
    const writeControl = useWriteControl("manage");
    const online = isDeviceOnline(computer.lastSeenAt, now);
    const availability = signInAvailability(data);
    const disabled = !online || writeControl.disabled;

    return (
        <View style={{ gap: 12 }}>
            <Text accessibilityRole="header" style={{ fontWeight: "600" }}>
                {computer.name}
                {online ? "" : ` (${text.offline})`}
            </Text>
            {hasFailedRead && data === undefined ? <Text>{text.loadFailed}</Text> : null}
            {data === undefined && !hasFailedRead ? <Text>{text.loading}</Text> : null}
            {data !== undefined && data !== null && data.agents.length === 0 ? <Text style={{ fontSize: 12 }}>{fill(text.noAgent, { device: computer.name })}</Text> : null}
            {availability !== undefined && availability !== "available"
                ? (
                <Text style={{ fontSize: 12 }}>{unavailableWords(availability, computer.name, text)}</Text>
                )
                : null}
            {writeControl.reason === undefined ? null : <Text style={{ fontSize: 12 }}>{writeControl.reason}</Text>}
            {failure === undefined
                ? null
                : (
                <Text accessibilityRole="alert" style={{ color: COLORS.error }}>
                    {failure === "failed" ? text.end.failed : text.refusal[failure]}
                </Text>
                )}
            {availability === "available" && data !== undefined && data !== null
                ? data.agents.map((agent) => (
                      <AgentRow
                          actions={actions}
                          agent={agent}
                          attempt={data.attempts.find((candidate) => candidate.agentKey === agent.agentKey)}
                          busy={busy}
                          device={computer.name}
                          disabled={disabled}
                          key={agent.agentKey}
                          text={text}
                      />
                ))
                : null}
        </View>
    );
};

interface Read {
    at: number;
    computers: Computer[];
}

/** Each of the person's computers with its coding agents' sign-in. Only while `isEnabled` (this build's switch, `isAgentSignInRelayOn`); nothing is read without it. */
export const SignInScreen = ({ isEnabled }: { isEnabled: boolean }) => {
    const { hasToken, status } = useAuth();
    const isAppActive = useIsAppActive();
    const { refreshTick, reportRead } = useOffline();
    const [read, setRead] = useState<Read>();
    const [hasFailed, setHasFailed] = useState(false);
    const text = signInText();
    const canRead = isEnabled && status === "signed-in" && hasToken && isAppActive;

    useEffect(() => {
        if (!canRead) {
            return undefined;
        }

        let isActive = true;
        const refresh = async () => {
            const at = Date.now();
            const computers = await withCatch(
                async () => await readComputers(getClient()),
                () => undefined,
            );

            if (!isActive) {
                return;
            }

            setHasFailed(computers === undefined);

            if (computers !== undefined) {
                setRead({ at, computers });
                reportRead("succeeded");
            }
        };
        const timer = setInterval(refresh, REFRESH_MS);

        refresh();

        return () => {
            isActive = false;
            clearInterval(timer);
        };
    }, [canRead, refreshTick, reportRead]);

    const computers = signInComputers(read?.computers ?? []);
    let notice: string | undefined;

    if (!isEnabled) {
        notice = text.notAvailable;
    } else if (read === undefined) {
        notice = hasFailed ? text.loadFailed : text.loading;
    } else if (computers.length === 0) {
        notice = text.noComputer;
    }

    return (
        <ScrollView contentContainerStyle={{ gap: 24, padding: 16 }}>
            <Stack.Screen options={{ title: text.title }} />
            {notice === undefined ? null : <Text accessibilityLiveRegion="polite">{notice}</Text>}
            {isEnabled
                ? computers.map((computer) => (
                      // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
                      <ComputerBlock computer={computer} key={computer._id} now={read?.at ?? 0} text={text} />
                ))
                : null}
        </ScrollView>
    );
};
