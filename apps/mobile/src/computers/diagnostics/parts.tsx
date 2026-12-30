import { Pressable, Text, View } from "react-native";

import { COLORS } from "@/lib/colors";

import type { DiagnosticsText } from "./text";
import type { UsageRead } from "./use-usage";

export const ActionButton = ({
    accessibilityLabel,
    disabled = false,
    isPicked,
    label,
    onPress,
}: {
    accessibilityLabel?: string;
    disabled?: boolean;
    /** Set for one of a choice. */
    isPicked?: boolean;
    label: string;
    onPress: () => void;
}) => (
    <Pressable
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityRole={isPicked === undefined ? "button" : "tab"}
        accessibilityState={{ disabled, ...isPicked !== undefined && { selected: isPicked } }}
        disabled={disabled}
        onPress={onPress}
        style={{
            alignItems: "center",
            backgroundColor: isPicked === true ? COLORS.ink : COLORS.paper,
            borderColor: COLORS.edge,
            borderRadius: 8,
            borderWidth: 1,
            justifyContent: "center",
            minHeight: 44,
            opacity: disabled ? 0.5 : 1,
            paddingHorizontal: 12,
        }}
    >
        <Text style={{ color: isPicked === true ? COLORS.paper : COLORS.ink }}>{label}</Text>
    </Pressable>
);

export interface Option<T extends string> {
    label: string;
    value: T;
}

/** One of a few, side by side. */
export const Choice = <T extends string>({ onPick, options, picked }: { onPick: (value: T) => void; options: ReadonlyArray<Option<T>>; picked: T }) => (
    <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {options.map(({ label, value }) => (
            <ActionButton isPicked={value === picked} key={value} label={label} onPress={() => onPick(value)} />
        ))}
    </View>
);

export const ReadFailed = ({ failure, onRetry, text }: { failure: NonNullable<UsageRead<unknown>["failure"]>; onRetry: () => void; text: DiagnosticsText }) => (
    <View style={{ gap: 12 }}>
        <Text accessibilityRole="alert" style={{ color: COLORS.error }}>{text.failure[failure]}</Text>
        <ActionButton label={text.retry} onPress={onRetry} />
    </View>
);
