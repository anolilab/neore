import { Link } from "expo-router";
import { useState } from "react";
import { AccessibilityInfo, FlatList, Pressable, Text, TextInput, View } from "react-native";

import { fill } from "@/chat/collections/text";

import { searchText } from "./text";
import type { ChatSearch } from "./use-chat-search";
import { useChatSearch } from "./use-chat-search";
import { useRecentSearches } from "./use-recent-searches";

const TOUCH = { justifyContent: "center", minHeight: 44, minWidth: 44 } as const;

/** Search over the person's chats. While the field is empty it offers their last searches: run one again, remove one, or clear all. */
export const ChatSearchScreen = () => {
    const [text] = useState(() => searchText());
    const [query, setQuery] = useState("");
    const { retry, search } = useChatSearch(query);
    const { clear, recent, record, remove } = useRecentSearches();
    const isEmpty = query.trim() === "";

    const removeOne = (past: string) => {
        remove(past);
        AccessibilityInfo.announceForAccessibility(fill(text.removed, { query: past }));
    };

    const clearAll = () => {
        clear();
        AccessibilityInfo.announceForAccessibility(text.cleared);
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
                return recent.length === 0 ? text.hint : undefined;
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

    return (
        <View style={{ flex: 1 }}>
            <View style={{ alignItems: "center", flexDirection: "row", gap: 8, paddingHorizontal: 16, paddingTop: 12 }}>
                <TextInput
                    accessibilityLabel={text.title}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoFocus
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
                <Text
                    accessibilityLiveRegion="polite"
                    accessibilityRole={search.kind === "failed" || search.kind === "offline" ? "alert" : undefined}
                    style={{ padding: 16 }}
                >
                    {message}
                </Text>
                )}
            {search.kind === "failed"
                ? (
                <Pressable accessibilityRole="button" onPress={retry} style={{ ...TOUCH, paddingHorizontal: 16 }}>
                    <Text style={{ fontWeight: "600" }}>{text.tryAgain}</Text>
                </Pressable>
                )
                : null}
            {isEmpty && recent.length > 0
                ? (
                <FlatList
                    data={recent}
                    keyboardShouldPersistTaps="handled"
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
                    data={search.chats}
                    keyboardShouldPersistTaps="handled"
                    keyExtractor={(chat) => chat.id}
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
