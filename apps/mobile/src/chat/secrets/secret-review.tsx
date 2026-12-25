import type { HeldSecret } from "@neore/ai/utils";
import { SECRET_HEADER_NAME_MAX, SECRET_HEADER_VALUE_MAX, SECRET_PROVIDERS, secretProviderName } from "@neore/backend/request-secret-limits";
import { destinationKey, isSavableSecret, MCP_DESTINATION, savesSecret } from "@neore/backend/secret-destination";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, KeyboardAvoidingView, Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { withCatch } from "@/lib/guarded";
import { settleQuietly } from "@/offline/quietly";

import type { SecretDecision } from "./held-secrets";
import type { ReviewRow } from "./review-rows";
import { AS_TYPED, isDecided, isPlaceTaken, LEAVE_OUT, startRow } from "./review-rows";
import type { SecretClient, SecretServer } from "./save-secret";
import { readSecretServers, saveSecret } from "./save-secret";
import type { SecretText } from "./text";

const FIELD = { borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, color: COLORS.ink, minHeight: 44, padding: 10 } as const;

const Choice = ({ isChosen, isDisabled, label, onPress }: { isChosen: boolean; isDisabled: boolean; label: string; onPress: () => void }) => (
    <Pressable
        accessibilityLabel={label}
        accessibilityRole="radio"
        accessibilityState={{ checked: isChosen, disabled: isDisabled }}
        disabled={isDisabled}
        onPress={onPress}
        style={{ justifyContent: "center", minHeight: 44, opacity: isDisabled ? 0.4 : 1 }}
    >
        <Text style={{ color: COLORS.ink, fontWeight: isChosen ? "600" : "400" }}>{`${isChosen ? "◉" : "○"} ${label}`}</Text>
    </Pressable>
);

/** The person's MCP servers, or why there are none to choose from yet. */
type Servers = "failed" | "loading" | ReadonlyArray<SecretServer>;

interface ServerChoicesProps {
    chosen: string;
    isDisabled: boolean;
    onChoose: (server: string) => void;
    onRetry: () => void;
    servers: Servers;
    text: SecretText;
}

const ServerChoices = ({ chosen, isDisabled, onChoose, onRetry, servers, text }: ServerChoicesProps) => {
    if (servers === "loading") {
        return (
            <Text accessibilityLiveRegion="polite" style={{ color: COLORS.ink }}>
                {text.serversLoading}
            </Text>
        );
    }

    if (servers === "failed") {
        return (
            <View>
                <Text accessibilityRole="alert" style={{ color: COLORS.error }}>
                    {text.serversFailed}
                </Text>
                <Pressable accessibilityRole="button" onPress={onRetry} style={{ justifyContent: "center", minHeight: 44 }}>
                    <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{text.serversRetry}</Text>
                </Pressable>
            </View>
        );
    }

    if (servers.length === 0) {
        return <Text style={{ color: COLORS.ink }}>{text.noServers}</Text>;
    }

    return servers.map(({ name }) => <Choice isChosen={chosen === name} isDisabled={isDisabled} key={name} label={name} onPress={() => onChoose(name)} />);
};

interface RowViewProps {
    isDisabled: boolean;
    onChange: (patch: Partial<ReviewRow>) => void;
    onRetryServers: () => void;
    problem: string | undefined;
    row: ReviewRow;
    servers: Servers;
    text: SecretText;
}

/** One secret: where it goes, and its value, hidden until the person asks to see it. */
const RowView = ({ isDisabled, onChange, onRetryServers, problem, row, servers, text }: RowViewProps) => {
    const [isShown, setIsShown] = useState(false);
    const { destination } = row;
    const canSave = isSavableSecret(row.value);
    const isHeader = destination.kind === MCP_DESTINATION;
    const choose = (kind: string) => onChange({ destination: { ...destination, kind } });

    return (
        <View style={{ borderColor: COLORS.line, borderRadius: 10, borderWidth: 1, gap: 8, padding: 12 }}>
            <Text accessibilityRole="header" style={{ color: COLORS.ink, fontWeight: "600" }}>
                {row.id === "" ? text.secret : `${text.secret} ${row.id}`}
            </Text>
            {canSave ? null : <Text style={{ color: COLORS.quiet, fontSize: 13 }}>{text.notSavable}</Text>}
            <View accessibilityLabel={text.where} accessibilityRole="radiogroup">
                <Text style={{ color: COLORS.quiet, fontSize: 13 }}>{text.where}</Text>
                {SECRET_PROVIDERS.map((provider) => (
                    <Choice
                        isChosen={destination.kind === provider}
                        isDisabled={isDisabled || !canSave}
                        key={provider}
                        label={fill(text.keyOf, { provider: secretProviderName(provider) })}
                        onPress={() => choose(provider)}
                    />
                ))}
                <Choice isChosen={isHeader} isDisabled={isDisabled || !canSave} label={text.mcp} onPress={() => choose(MCP_DESTINATION)} />
                {row.id === ""
                    ? null
                    : (
                    <>
                        <Choice isChosen={destination.kind === LEAVE_OUT} isDisabled={isDisabled} label={text.leaveOut} onPress={() => choose(LEAVE_OUT)} />
                        <Choice isChosen={destination.kind === AS_TYPED} isDisabled={isDisabled} label={text.asTyped} onPress={() => choose(AS_TYPED)} />
                    </>
                    )}
            </View>
            {isHeader
                ? (
                <View style={{ gap: 8 }}>
                    <View accessibilityLabel={text.server} accessibilityRole="radiogroup">
                        <Text style={{ color: COLORS.quiet, fontSize: 13 }}>{text.server}</Text>
                        <ServerChoices
                            chosen={destination.server}
                            isDisabled={isDisabled}
                            onChoose={(server) => onChange({ destination: { ...destination, server } })}
                            onRetry={onRetryServers}
                            servers={servers}
                            text={text}
                        />
                    </View>
                    <Text style={{ color: COLORS.quiet, fontSize: 13 }}>{text.header}</Text>
                    <TextInput
                        accessibilityLabel={text.header}
                        autoCapitalize="none"
                        autoCorrect={false}
                        editable={!isDisabled}
                        maxLength={SECRET_HEADER_NAME_MAX}
                        onChangeText={(header) => onChange({ destination: { ...destination, header } })}
                        style={FIELD}
                        value={destination.header}
                    />
                </View>
                )
                : null}
            {savesSecret(destination) || row.id === ""
                ? (
                <View>
                    <Text style={{ color: COLORS.quiet, fontSize: 13 }}>{text.secret}</Text>
                    <View style={{ alignItems: "center", flexDirection: "row", gap: 8 }}>
                    <TextInput
                        accessibilityLabel={text.secret}
                        autoCapitalize="none"
                        autoComplete="off"
                        autoCorrect={false}
                        editable={!isDisabled}
                        maxLength={SECRET_HEADER_VALUE_MAX}
                        onChangeText={(value) => onChange({ value })}
                        secureTextEntry={!isShown}
                        spellCheck={false}
                        style={{ ...FIELD, flex: 1 }}
                        // No password manager offers to save it, and the system fills nothing in.
                        textContentType="none"
                        value={row.value}
                    />
                    <Pressable
                        accessibilityRole="button"
                        onPress={() => setIsShown(!isShown)}
                        style={{ justifyContent: "center", minHeight: 44, minWidth: 44 }}
                    >
                        <Text style={{ color: COLORS.ink }}>{isShown ? text.hide : text.show}</Text>
                    </Pressable>
                    </View>
                </View>
                )
                : null}
            {problem === undefined
                ? null
                : (
                <Text accessibilityRole="alert" style={{ color: COLORS.error, fontSize: 13 }}>
                    {problem}
                </Text>
                )}
        </View>
    );
};

const EMPTY_SECRET: HeldSecret = { id: "", value: "" };

interface SecretReviewProps {
    client: () => SecretClient;
    /** Off while offline or while a connection is checked: nothing can be saved then. */
    control: { disabled: boolean; reason: string | undefined };
    /** Whether the message goes out once every secret is decided. */
    isSending: boolean;
    /** The tokens of the draft whose value is gone (the app was closed). */
    missing: ReadonlyArray<string>;
    onCancel: () => void;
    /** Every secret is decided. */
    onDone: () => void;
    /** One is decided: the line takes its token's place in the draft, and "typed" puts the value back. The id is empty for one added by hand. */
    onSettled: (id: string, decision: SecretDecision, value: string) => void;
    /** Where secrets of this message went before this review: another one there would overwrite them. */
    savedPlaces: ReadonlyArray<string>;
    /** The secrets to decide; none for one the person adds by hand. */
    secrets: ReadonlyArray<HeldSecret>;
    text: SecretText;
}

/**
 * The secrets of a draft, decided together before it is sent, or one the person adds by hand. A decided one leaves the list and the draft at
 * once, so a save that fails keeps only its own row. Closing the chat ends the review: nothing more is saved then.
 */
export const SecretReview = ({ client, control, isSending, missing, onCancel, onDone, onSettled, savedPlaces: savedBefore, secrets, text }: SecretReviewProps) => {
    const isAdding = secrets.length === 0 && missing.length === 0;
    const [rows, setRows] = useState<ReadonlyArray<ReviewRow>>(() => (isAdding ? [EMPTY_SECRET] : secrets).map((secret) => startRow(secret)));
    const [servers, setServers] = useState<Servers>("loading");
    const [savedPlaces, setSavedPlaces] = useState(savedBefore);
    const [isSaving, setIsSaving] = useState(false);
    const isOpen = useRef(true);
    const needsServers = rows.some((row) => row.destination.kind === MCP_DESTINATION);
    // Counts the reads asked for: a server that moved is read again.
    const [readCount, setReadCount] = useState(0);

    useEffect(() => {
        isOpen.current = true;

        return () => {
            isOpen.current = false;
        };
    }, []);

    useEffect(() => {
        if (!needsServers) {
            return undefined;
        }

        let isActive = true;
        const read = async () => {
            const found = await withCatch(
                async () => await readSecretServers(client()),
                () => undefined,
            );

            if (isActive) {
                // A list read before stays: a failed read again takes no choice away.
                setServers((current) => found ?? (typeof current === "string" ? "failed" : current));
            }
        };

        read();

        return () => {
            isActive = false;
        };
    }, [client, needsServers, readCount]);

    const known = typeof servers === "string" ? [] : servers;
    // Leaving a secret out, or in, needs no connection.
    const isHeldUp = control.disabled && rows.some((row) => savesSecret(row.destination));
    const canSubmit = !isHeldUp && !isSaving && rows.every((row) => isDecided(row, { rows, savedPlaces, servers: known }));
    const retryServers = () => {
        setServers("loading");
        setReadCount((count) => count + 1);
    };
    const change = (id: string, patch: Partial<ReviewRow>) => {
        setRows((current) =>
            current.map((row) => {
                return { ...row, ...row.id === id && { failure: undefined, ...patch } };
            }),
        );
    };
    const problemOf = (row: ReviewRow): string | undefined => {
        if (row.failure !== undefined) {
            return text[row.failure];
        }

        return isPlaceTaken(row, rows, savedPlaces) ? text.taken : undefined;
    };
    const lineOf = ({ destination: { header, kind, server } }: ReviewRow): string => {
        if (kind === MCP_DESTINATION) {
            return fill(text.savedHeader, { header: header.trim(), server });
        }

        return fill(text.savedKey, { provider: secretProviderName(kind) });
    };

    // One row: `undefined` once it is decided, else the row with why it was not saved.
    const settleRow = async (row: ReviewRow): Promise<ReviewRow | undefined> => {
        if (!savesSecret(row.destination)) {
            onSettled(row.id, row.destination.kind === AS_TYPED ? "typed" : { line: "" }, row.value);

            return undefined;
        }

        const failure = await saveSecret(client(), { destination: row.destination, servers: known, value: row.value });

        if (failure !== undefined) {
            return { ...row, failure };
        }

        const place = destinationKey(row.destination);

        setSavedPlaces((current) => [...current, place]);
        // Also when the review was closed meanwhile (an alert's chat came to the front): it is saved, and must not be asked about again.
        onSettled(row.id, { line: lineOf(row), place }, row.value);

        return undefined;
    };

    const submit = async () => {
        setIsSaving(true);

        const failed: ReviewRow[] = [];

        // One after the other: each save rewrites the same settings row.
        for (const row of rows) {
            if (!isOpen.current) {
                return;
            }

            // eslint-disable-next-line no-await-in-loop -- see above
            const left = await settleRow(row);

            if (left !== undefined) {
                failed.push(left);
            }
        }

        if (!isOpen.current) {
            return;
        }

        setIsSaving(false);
        setRows(failed);

        if (failed.length > 0) {
            AccessibilityInfo.announceForAccessibility(text[failed[0]?.failure ?? "failed"]);
            setReadCount((count) => count + 1);

            return;
        }

        for (const id of missing) {
            onSettled(id, { line: "" }, "");
        }

        onDone();
    };

    // A save in flight keeps the sheet: its answer is what takes the token out of the draft.
    const close = () => {
        if (!isSaving) {
            onCancel();
        }
    };

    return (
        <Modal animationType="slide" onRequestClose={close} presentationStyle="pageSheet" visible>
            <KeyboardAvoidingView behavior="padding" style={{ backgroundColor: COLORS.paper, flex: 1 }}>
                <ScrollView contentContainerStyle={{ gap: 12, padding: 16 }} keyboardShouldPersistTaps="handled">
                    <Text accessibilityRole="header" style={{ color: COLORS.ink, fontSize: 17, fontWeight: "600" }}>
                        {isAdding ? text.add : text.reviewTitle}
                    </Text>
                    <Text style={{ color: COLORS.ink }}>{isAdding ? text.addBody : text.reviewBody}</Text>
                    {rows.map((row) => (
                        <RowView
                            isDisabled={isSaving}
                            key={row.id}
                            onChange={(patch) => change(row.id, patch)}
                            onRetryServers={retryServers}
                            problem={problemOf(row)}
                            row={row}
                            servers={servers}
                            text={text}
                        />
                    ))}
                    {missing.length > 0 ? <Text style={{ color: COLORS.ink }}>{text.missing}</Text> : null}
                    {isHeldUp && control.reason !== undefined ? <Text style={{ color: COLORS.ink }}>{control.reason}</Text> : null}
                    <View style={{ flexDirection: "row", gap: 16, justifyContent: "flex-end" }}>
                        <Pressable accessibilityRole="button" disabled={isSaving} onPress={close} style={{ justifyContent: "center", minHeight: 44, padding: 8 }}>
                            <Text style={{ color: COLORS.ink }}>{text.cancel}</Text>
                        </Pressable>
                        <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ busy: isSaving, disabled: !canSubmit }}
                            disabled={!canSubmit}
                            onPress={() => settleQuietly(submit())}
                            style={{ justifyContent: "center", minHeight: 44, opacity: canSubmit ? 1 : 0.5, padding: 8 }}
                        >
                            <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{isSending ? text.continueAndSend : text.continue}</Text>
                        </Pressable>
                    </View>
                </ScrollView>
            </KeyboardAvoidingView>
        </Modal>
    );
};
