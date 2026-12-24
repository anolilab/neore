import { Link } from "expo-router";
import { useEffect, useState } from "react";
import { AccessibilityInfo, FlatList, Platform, Pressable, Text, TextInput, View } from "react-native";

import { fill } from "@/chat/collections/text";

import { searchText } from "./text";
import type { ChatSearch } from "./use-chat-search";
import { useChatSearch } from "./use-chat-search";
import { useRecentSearches } from "./use-recent-searches";

/** Past any title worth looking for: a longer paste would only be refused. */
const MAX_QUERY_LENGTH = 500;

/** Lists under a field that keeps the keyboard up: a drag puts it away, and until then iOS leaves room to scroll past it. */
const LIST_KEYBOARD = { automaticallyAdjustKeyboardInsets: true, keyboardDismissMode: "on-drag", keyboardShouldPersistTaps: "handled" } as const;

/** Read out on both platforms. On iOS it waits its turn, so the key just typed does not cut it short. */
const say = (message: string): void => {
    if (Platform.OS === "ios") {
        AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
    } else {
        AccessibilityInfo.announceForAccessibility(message);
    }
};

const TOUCH = { justifyContent: "center", minHeight: 44, minWidth: 44 } as const;

/** Search over the person's chats. While the field is empty it offers their last searches: run one again, remove one, or clear all. */
export const ChatSearchScreen = () => {
    const [text] = useState(() => searchText());
    const [query, setQuery] = useState("");
    const { retry, search } = useChatSearch(query);
    const { clear, recent, record, remove } = useRecentSearches();
    const isEmpty = query.trim() === "";

    // Said once it is so: a change that could not be saved is not reported as done.
    const removeOne = async (past: string) => {
        if (await remove(past)) {
            say(fill(text.removed, { query: past }));
        }
    };

    const clearAll = async () => {
        if (await clear()) {
            say(text.cleared);
        }
    };

    /** The line under the field when there are no rows to show for it. */
    const messageOf = (state: ChatSearch): string | undefined => {
        switch (state.kind) {
            case "failed": {
                return text.failed;
            }
            case "found": {
                return state.chats.length === 0 ? fill(text.none, { query: query.trim() }) : undefined;
            }
            case "idle": {
                return recent?.length === 0 ? text.hint : undefined;
            }
            case "offline": {
                return text.offline;
            }
            default: {
                return text.searching;
            }
        }
    };
    const message = messageOf(search);
    // The outcome of a search, for a screen reader: the rows, or the line that stands in for them.
    const outcome = search.kind === "found" && search.chats.length > 0 ? fill(text.found, { count: String(search.chats.length) }) : message;
    const spoken = search.kind === "idle" || search.kind === "searching" ? undefined : outcome;

    useEffect(() => {
        if (spoken !== undefined) {
            say(spoken);
        }
    }, [spoken]);

    return (
        <View style={{ flex: 1 }}>
            <View style={{ alignItems: "center", flexDirection: "row", gap: 8, paddingHorizontal: 16, paddingTop: 12 }}>
                <TextInput
                    accessibilityLabel={text.title}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoFocus
                    maxLength={MAX_QUERY_LENGTH}
                    onChangeText={setQuery}
                    onSubmitEditing={() => {
                        record(query);
                    }}
                    placeholder={text.title}
                    returnKeyType="search"
                    style={{ borderColor: "#ccc", borderRadius: 10, borderWidth: 1, flex: 1, fontSize: 16, minHeight: 44, padding: 10 }}
                    value={query}
                />
                {query === ""
                    ? null
                    : (
                    <Pressable
                        accessibilityLabel={text.clearField}
                        accessibilityRole="button"
                        onPress={() => {
                            setQuery("");
                        }}
                        style={{ ...TOUCH, alignItems: "center" }}
                    >
                        <Text style={{ fontSize: 18 }}>✕</Text>
                    </Pressable>
                    )}
            </View>
            {message === undefined
                ? null
                : (
                <Text numberOfLines={3} style={{ padding: 16 }}>
                    {message}
                </Text>
                )}
            {search.kind === "failed" || search.kind === "offline"
                ? (
                <Pressable accessibilityRole="button" onPress={retry} style={{ ...TOUCH, paddingHorizontal: 16 }}>
                    <Text style={{ fontWeight: "600" }}>{text.tryAgain}</Text>
                </Pressable>
                )
                : null}
            {isEmpty && recent !== undefined && recent.length > 0
                ? (
                <FlatList
                    {...LIST_KEYBOARD}
                    data={recent}
                    keyExtractor={(past) => past}
                    ListHeaderComponent={(
                        <View style={{ alignItems: "center", flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 16 }}>
                            <Text accessibilityRole="header" style={{ flexShrink: 1, fontWeight: "600" }}>{text.recent}</Text>
                            <Pressable accessibilityRole="button" onPress={clearAll} style={{ ...TOUCH, paddingLeft: 16 }}>
                                <Text>{text.clearAll}</Text>
                            </Pressable>
                        </View>
                    )}
                    renderItem={({ item: past }) => (
                        <View style={{ alignItems: "center", flexDirection: "row", paddingRight: 8 }}>
                            <Pressable
                                accessibilityRole="button"
                                onPress={() => {
                                    setQuery(past);
                                    record(past);
                                }}
                                style={{ flex: 1, justifyContent: "center", minHeight: 48, paddingHorizontal: 16 }}
                            >
                                <Text numberOfLines={1}>{past}</Text>
                            </Pressable>
                            <Pressable
                                accessibilityLabel={fill(text.remove, { query: past })}
                                accessibilityRole="button"
                                onPress={() => {
                                    removeOne(past);
                                }}
                                style={{ ...TOUCH, alignItems: "center" }}
                            >
                                <Text>✕</Text>
                            </Pressable>
                        </View>
                    )}
                />
                )
                : null}
            {search.kind === "found" && search.chats.length > 0
                ? (
                <FlatList
                    {...LIST_KEYBOARD}
                    data={search.chats}
                    keyExtractor={(chat) => chat.id}
                    ListFooterComponent={search.isCut ? <Text style={{ padding: 16 }}>{fill(text.more, { count: String(search.chats.length) })}</Text> : undefined}
                    renderItem={({ item: chat }) => (
                        <Link
                            asChild
                            href={`/chat/${chat.id}`}
                            onPress={() => {
                                record(query);
                            }}
                        >
                            <Pressable accessibilityRole="link" style={{ justifyContent: "center", minHeight: 48, paddingHorizontal: 16, paddingVertical: 12 }}>
                                <Text numberOfLines={1}>{chat.title || text.untitled}</Text>
                                {chat.reference === undefined ? null : <Text numberOfLines={1} style={{ fontSize: 12 }}>{chat.reference}</Text>}
                                {chat.isArchived ? <Text style={{ fontSize: 12 }}>{text.archived}</Text> : null}
                            </Pressable>
                        </Link>
                    )}
                />
                )
                : null}
        </View>
    );
};
