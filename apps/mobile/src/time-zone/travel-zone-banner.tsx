import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform, Pressable, Text, useColorScheme, View } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { fill } from "@/chat/collections/text";
import { useIsAppActive } from "@/chat/use-app-active";
import { withCatch } from "@/lib/guarded";
import { useOffline, useWriteControl } from "@/offline/offline-context";

import { travelText } from "./text";
import type { TravelNotice } from "./travel-check";
import { travelZone } from "./travel-store";

const LIGHT = { background: "#e8f0fe", error: "#b00020", text: "#111111" };
const DARK = { background: "#1f2a44", error: "#ff8a80", text: "#f2f2f2" };

/**
 * Says that the phone is in another time zone than the account and offers to switch, or that it switched, for a person who turned that
 * on. It looks whenever the app comes to the front or back online. The container stays mounted, so Android announces the text.
 */
export const TravelZoneBanner = () => {
    const { hasToken, status, user } = useAuth();
    const isActive = useIsAppActive();
    const { refreshTick } = useOffline();
    const { disabled } = useWriteControl("manage");
    const [notice, setNotice] = useState<TravelNotice | undefined>();
    const [hasFailed, setHasFailed] = useState(false);
    const text = travelText();
    const colors = useColorScheme() === "dark" ? DARK : LIGHT;
    const userId = status === "signed-in" && hasToken ? user?.id : undefined;

    useEffect(() => {
        if (userId === undefined || !isActive) {
            return undefined;
        }

        let isCurrent = true;

        const look = async () => {
            const found = await travelZone.check(userId);

            if (isCurrent) {
                setHasFailed(false);
                // A switch it already told of stays on screen: the next look finds nothing to say.
                setNotice((shown) => found ?? (shown?.kind === "updated" ? shown : undefined));
                travelZone.told();
            }
        };

        withCatch(look, (error) => {
            console.warn("Could not look at the time zone.", error);
        });

        return () => {
            isCurrent = false;
        };
    }, [isActive, refreshTick, userId]);

    let message = "";

    if (notice !== undefined) {
        message = notice.kind === "updated"
            ? fill(text.updated, { device: notice.deviceZone })
            : fill(text.offer, { device: notice.deviceZone, saved: notice.savedZone });
    }

    // VoiceOver reads no live region, so the notice is announced on iOS.
    useEffect(() => {
        if (message !== "" && Platform.OS === "ios") {
            AccessibilityInfo.announceForAccessibility(message);
        }
    }, [message]);

    const switchZone = (deviceZone: string) => {
        setHasFailed(false);
        withCatch(
            async () => {
                await travelZone.switchTo(deviceZone);
                setNotice({ deviceZone, kind: "updated" });
            },
            () => {
                setHasFailed(true);
            },
        );
    };
    const keepZone = (deviceZone: string) => {
        setNotice(undefined);

        if (userId !== undefined) {
            withCatch(async () => await travelZone.keep(userId, deviceZone), (error) => {
                console.warn("Could not remember the time zone choice.", error);
            });
        }
    };

    return (
        <View accessibilityLiveRegion="polite" style={{ backgroundColor: message === "" ? undefined : colors.background }}>
            {message === "" ? null : <Text style={{ color: colors.text, padding: 8 }}>{message}</Text>}
            {hasFailed ? <Text accessibilityRole="alert" style={{ color: colors.error, paddingHorizontal: 8 }}>{text.failed}</Text> : null}
            {notice?.kind === "offer"
                ? (
                <View style={{ flexDirection: "row", gap: 8, paddingHorizontal: 8 }}>
                    <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ disabled }}
                        disabled={disabled}
                        onPress={() => switchZone(notice.deviceZone)}
                        style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 8 }}
                    >
                        <Text style={{ color: colors.text, fontWeight: "600" }}>{text.switchZone}</Text>
                    </Pressable>
                    <Pressable
                        accessibilityRole="button"
                        onPress={() => keepZone(notice.deviceZone)}
                        style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 8 }}
                    >
                        <Text style={{ color: colors.text }}>{fill(text.keep, { zone: notice.savedZone })}</Text>
                    </Pressable>
                </View>
                )
                : null}
        </View>
    );
};
