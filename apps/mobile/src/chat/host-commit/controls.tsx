import { Pressable, Text, TextInput, View } from "react-native";

import { COLORS } from "@/lib/colors";

import { MIN_TARGET } from "./size";

interface FieldProps {
    hint?: string;
    isInvalid?: boolean;
    isMultiline?: boolean;
    isReadOnly: boolean;
    label: string;
    maxLength?: number;
    onChange: (value: string) => void;
    value: string;
}

/** A labelled text field: the label is the field's accessible name, and a problem is its hint. */
export const Field = ({ hint, isInvalid = false, isMultiline = false, isReadOnly, label, maxLength, onChange, value }: FieldProps) => (
    <View style={{ gap: 6 }}>
        {/* The input's own label is its name: reading this one too would say it twice. */}
        <Text accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ color: COLORS.ink, fontWeight: "600" }}>
            {label}
        </Text>
        <TextInput
            accessibilityHint={hint}
            accessibilityLabel={label}
            accessibilityState={{ disabled: isReadOnly }}
            autoCapitalize="sentences"
            editable={!isReadOnly}
            maxLength={maxLength}
            multiline={isMultiline}
            onChangeText={onChange}
            style={{
                borderColor: isInvalid ? COLORS.error : COLORS.edge,
                borderRadius: 8,
                borderWidth: 1,
                color: COLORS.ink,
                minHeight: isMultiline ? 96 : MIN_TARGET,
                opacity: isReadOnly ? 0.6 : 1,
                paddingHorizontal: 10,
                paddingVertical: 8,
                textAlignVertical: isMultiline ? "top" : "center",
            }}
            value={value}
        />
        {hint === undefined
            ? null
            : (
            <Text accessibilityRole="alert" style={{ color: COLORS.error, fontSize: 13 }}>
                {hint}
            </Text>
            )}
    </View>
);

interface ActionProps {
    isDisabled?: boolean;
    isPrimary?: boolean;
    label: string;
    onPress: () => void;
}

/** A button at least 44 points tall. */
export const Action = ({ isDisabled = false, isPrimary = false, label, onPress }: ActionProps) => (
    <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: isDisabled }}
        disabled={isDisabled}
        onPress={onPress}
        style={{
            alignItems: "center",
            backgroundColor: isPrimary ? COLORS.ink : COLORS.paper,
            borderColor: COLORS.ink,
            borderRadius: 8,
            borderWidth: 1,
            justifyContent: "center",
            minHeight: MIN_TARGET,
            opacity: isDisabled ? 0.5 : 1,
            paddingHorizontal: 16,
        }}
    >
        <Text style={{ color: isPrimary ? COLORS.paper : COLORS.ink, fontWeight: "600" }}>{label}</Text>
    </Pressable>
);
