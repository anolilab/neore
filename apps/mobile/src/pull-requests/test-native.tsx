/* eslint-disable react-refresh/only-export-components -- a stand-in for a module, never refreshed */
import type { ReactNode } from "react";
import { createElement, Fragment, useEffect } from "react";

/**
 * `react-native`'s primitives as plain DOM elements, for the render tests of these screens: the real ones cannot load in Node. Names,
 * roles and states reach the DOM as a screen reader would hear them, so a test looks for what the person is given.
 */
interface BaseProps {
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean; selected?: boolean };
    children?: ReactNode;
}

const ariaOf = ({ accessibilityLabel, accessibilityRole, accessibilityState }: BaseProps) => {
    return {
        "aria-checked": accessibilityState?.checked,
        "aria-label": accessibilityLabel,
        "aria-selected": accessibilityState?.selected,
        role: accessibilityRole,
    };
};

const Box = ({ children, ...props }: BaseProps) => <div {...ariaOf(props)}>{children}</div>;

const slot = (part: ReactNode): ReactNode => part;

/** Says it is on screen as soon as it is mounted, as Android does while the real one still fades in. */
const Dialog = ({ children, onShow }: { children?: ReactNode; onShow?: () => void }) => {
    useEffect(() => onShow?.(), [onShow]);

    return <div role="dialog">{children}</div>;
};

interface ListProps {
    data: unknown[];
    keyExtractor: (item: unknown, index: number) => string;
    ListEmptyComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    ListHeaderComponent?: ReactNode;
    renderItem: (info: { index: number; item: unknown }) => ReactNode;
}

export const nativeStub = (announce: (message: string) => void) => {
    return {
        AccessibilityInfo: { announceForAccessibility: announce },
        Alert: {
            /** The person chooses the last button, which does what the alert asks about. */
            alert: (_title: string, _message: string, buttons: { onPress?: () => void }[]) => buttons.at(-1)?.onPress?.(),
        },
        BackHandler: {
            addEventListener: () => {
                return { remove: () => {} };
            },
        },
        FlatList: ({ data, keyExtractor, ListEmptyComponent, ListFooterComponent, ListHeaderComponent, renderItem }: ListProps) => (
            <div>
                {slot(ListHeaderComponent)}
                {data.length === 0 ? slot(ListEmptyComponent) : data.map((item, index) => createElement(Fragment, { key: keyExtractor(item, index) }, renderItem({ index, item })))}
                {slot(ListFooterComponent)}
            </div>
        ),
        Linking: { openURL: async () => {} },
        Modal: Dialog,
        Platform: { OS: "ios", select: (options: { default?: string; ios?: string }) => options.ios ?? options.default },
        Pressable: ({ children, disabled, onPress, ...props }: BaseProps & { disabled?: boolean; onPress?: () => void }) => (
            <button {...ariaOf(props)} disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
        ),
        ScrollView: Box,
        Text: ({ children, ...props }: BaseProps) => <span {...ariaOf(props)}>{children}</span>,
        TextInput: ({ accessibilityLabel, onChangeText, value }: { accessibilityLabel: string; onChangeText: (text: string) => void; value: string }) => (
            <textarea aria-label={accessibilityLabel} onChange={(event) => onChangeText(event.target.value)} value={value} />
        ),
        View: Box,
    };
};
