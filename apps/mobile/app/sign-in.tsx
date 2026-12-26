import { Link } from "expo-router";
import { useState } from "react";
import { AccessibilityInfo, Pressable, Text, View } from "react-native";

import { useSignedOutNotice } from "@/auth/access-refusal";
import { useAuth } from "@/auth/auth-state";
import { withFinally } from "@/lib/guarded";

import { COLORS } from "../src/lib/colors";

const SignInScreen = () => {
    const { signIn } = useAuth();
    const notice = useSignedOutNotice();
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const onPress = async () => {
        setBusy(true);
        setError(null);
        // The button's busy state is read only when it has focus; the announcement reaches VoiceOver and TalkBack either way.
        AccessibilityInfo.announceForAccessibility("Opening sign-in");

        const attempt = async () => {
            try {
                await signIn();
            } catch (error_) {
                setError(error_ instanceof Error ? error_.message : "Sign-in failed.");
            }
        };

        // `withFinally`, not `try … finally`: the React Compiler skips a component that holds a `finally`.
        await withFinally(attempt, () => {
            setBusy(false);
        });
    };

    return (
        <View style={{ flex: 1, gap: 16, justifyContent: "center", padding: 24 }}>
            {notice ? <Text accessibilityRole="alert">{notice}</Text> : null}
            <Pressable
                accessibilityRole="button"
                accessibilityState={{ busy, disabled: busy }}
                disabled={busy}
                onPress={onPress}
                style={{ alignItems: "center", backgroundColor: COLORS.ink, borderRadius: 10, padding: 14 }}
            >
                <Text style={{ color: COLORS.paper, fontWeight: "600" }}>{busy ? "Opening sign-in..." : "Sign in with Neore"}</Text>
            </Pressable>
            {error
                ? (
                <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ color: COLORS.error }}>
                    {error}
                </Text>
                )
                : null}
            <Link asChild href="/settings">
                <Pressable accessibilityRole="link" style={{ alignItems: "center", justifyContent: "center", minHeight: 44, paddingHorizontal: 12 }}>
                    <Text style={{ textDecorationLine: "underline" }}>Settings</Text>
                </Pressable>
            </Link>
        </View>
    );
};

export default SignInScreen;
