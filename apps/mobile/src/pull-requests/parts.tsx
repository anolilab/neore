import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";

import { COLORS } from "@/lib/colors";
import { useOffline } from "@/offline/offline-context";

import type { HostFailure } from "./ask-host";
import { ERROR_TEXT, SMALL } from "./styles";
import { pullRequestText } from "./text";
import { ageWords, failureWords } from "./words";

const CLOCK_MS = 30_000;

/** How old the status on screen is, kept current while it is looked at, and the control that reads it again. */
export const ReadAge = ({ isReading, onRefresh, readAt }: { isReading: boolean; onRefresh: () => void; readAt: number | undefined }) => {
    const text = pullRequestText();
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);

        return () => clearInterval(timer);
    }, []);

    return (
        <View style={{ alignItems: "center", flexDirection: "row", gap: 12, justifyContent: "space-between", paddingHorizontal: 16 }}>
            <Text style={{ ...SMALL, flexShrink: 1 }}>{readAt === undefined ? "" : ageWords(readAt, Math.max(now, readAt), text)}</Text>
            <Pressable
                accessibilityRole="button"
                accessibilityState={{ busy: isReading, disabled: isReading }}
                disabled={isReading}
                onPress={onRefresh}
                style={{ justifyContent: "center", minHeight: 44, minWidth: 44, opacity: isReading ? 0.5 : 1 }}
            >
                <Text style={{ fontWeight: "600" }}>{isReading ? text.refreshing : text.refresh}</Text>
            </Pressable>
        </View>
    );
};

/** Why there is nothing on screen, or why it could not be read again. Offline says so itself: every read fails then. */
export const ReadNotice = ({ failure, hasData, host }: { failure: HostFailure | undefined; hasData: boolean; host: string }) => {
    const text = pullRequestText();
    const { isOffline } = useOffline();

    if (isOffline) {
        return (
            <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ padding: 16 }}>
                {text.offline}
            </Text>
        );
    }

    if (failure !== undefined) {
        return (
            <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ ...ERROR_TEXT, padding: 16 }}>
                {failureWords(failure, host, text)}
            </Text>
        );
    }

    if (!hasData) {
        return (
            <Text accessibilityRole="progressbar" style={{ padding: 16 }}>
                {text.loading}
            </Text>
        );
    }

    return null;
};

/** A row of tabs that wraps, so a longer language keeps every one on screen. */
export const Tabs = <Key extends string>({
    onSelect,
    selected,
    tabs,
}: {
    onSelect: (key: Key) => void;
    selected: Key;
    tabs: ReadonlyArray<{ key: Key; label: string }>;
}) => (
    <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, paddingHorizontal: 8 }}>
        {tabs.map(({ key, label }) => (
            <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: key === selected }}
                key={key}
                onPress={() => onSelect(key)}
                style={{ borderBottomColor: key === selected ? COLORS.ink : "transparent", borderBottomWidth: 2, justifyContent: "center", minHeight: 44, paddingHorizontal: 8 }}
            >
                <Text style={{ fontWeight: key === selected ? "600" : "400" }}>{label}</Text>
            </Pressable>
        ))}
    </View>
);

/** The next page of a list, and why the last one asked for did not come. */
export const LoadMore = ({
    failure,
    hasMore,
    host,
    isLoading,
    onPress,
}: {
    failure: HostFailure | undefined;
    hasMore: boolean;
    host: string;
    isLoading: boolean;
    onPress: () => void;
}) => {
    const text = pullRequestText();

    return (
        <>
            {failure === undefined
                ? null
                : (
                    <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ ...ERROR_TEXT, padding: 16 }}>
                        {failureWords(failure, host, text)}
                    </Text>
                )}
            {hasMore
                ? (
                    <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ busy: isLoading, disabled: isLoading }}
                        disabled={isLoading}
                        onPress={onPress}
                        style={{ justifyContent: "center", minHeight: 44, opacity: isLoading ? 0.5 : 1, paddingHorizontal: 16 }}
                    >
                        <Text style={{ fontWeight: "600" }}>{isLoading ? text.loading : text.loadMore}</Text>
                    </Pressable>
                )
                : null}
        </>
    );
};
