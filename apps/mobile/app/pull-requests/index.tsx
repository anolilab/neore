import type { HostCapabilityKey } from "@neore/backend/source-control/capabilities";
import { hostCapabilityOf } from "@neore/backend/source-control/capabilities";
import { developHostName, hostFor } from "@neore/backend/source-control/develop-hosts";
import type { InboxSection } from "@neore/backend/source-control/types";
import { INBOX_SECTIONS } from "@neore/backend/source-control/types";
import { Link } from "expo-router";
import { useState } from "react";
import { FlatList, Pressable, Text } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { pullRequestHref } from "@/pull-requests/address";
import { LoadMore, ReadAge, ReadNotice, Tabs } from "@/pull-requests/parts";
import { SMALL } from "@/pull-requests/styles";
import { pullRequestText } from "@/pull-requests/text";
import { useHosts, useInbox } from "@/pull-requests/use-pull-requests";

const CAPABILITIES: Record<InboxSection, HostCapabilityKey> = {
    drafts: "inbox.drafts",
    mine: "inbox.mine",
    needsMyReview: "inbox.needsMyReview",
    readyToMerge: "inbox.readyToMerge",
};

/** One section of the person's pull requests, read from the Git host when it is opened. */
const Inbox = () => {
    const text = pullRequestText();
    const [pressed, setPressed] = useState(0);
    const { hosts, settled } = useHosts(pressed);
    const [picked, setPicked] = useState<string | undefined>(undefined);
    // A server that was picked and is gone since gives way to the first there is.
    const current = hostFor(hosts, undefined, picked) ?? hostFor(hosts, undefined, undefined);
    const host = current?.host;
    const label = host?.label ?? text.hostFallback;
    const connected = hosts.filter((candidate) => candidate.connected);
    const [chosen, setChosen] = useState<InboxSection>("needsMyReview");
    // Until the host's abilities are known every section is offered: one it lacks answers with its own refusal.
    const sections = INBOX_SECTIONS.filter((candidate) => host === undefined || hostCapabilityOf(host.capabilities, CAPABILITIES[candidate]).supported);
    // Another host may lack the section that was open.
    const section = sections.includes(chosen) ? chosen : sections[0] ?? chosen;
    const inbox = useInbox(section, current?.address ?? undefined);
    // The list read first is the connector's: that it is not connected says nothing while another host may be.
    const isEarly = !settled && inbox.failure === "not_connected";
    const refresh = (): void => {
        setPressed((count) => count + 1);
        inbox.refresh();
    };
    const ability = hostCapabilityOf(host?.capabilities, CAPABILITIES[section]);
    const isApproximate = section === "readyToMerge" && ability.supported && ability.degradation !== "none";

    return (
        <FlatList
            data={inbox.items}
            keyExtractor={(item) => `${item.repository}#${String(item.number)}`}
            ListEmptyComponent={inbox.data === undefined ? undefined : <Text style={{ padding: 16 }}>{text.listEmpty}</Text>}
            ListFooterComponent={
                <LoadMore failure={inbox.moreFailure} hasMore={inbox.hasMore} host={label} isLoading={inbox.isLoadingMore} onPress={inbox.loadMore} />
            }
            ListHeaderComponent={(
                <>
                    {connected.length > 1
                        ? (
                            <Tabs
                                onSelect={(address) => setPicked(address === "" ? undefined : address)}
                                selected={current?.address ?? ""}
                                tabs={connected.map((candidate) => {
                                    return { key: candidate.address ?? "", label: developHostName(candidate) };
                                })}
                            />
                        )
                        : null}
                    <Tabs
                        onSelect={setChosen}
                        selected={section}
                        tabs={sections.map((key) => {
                            return { key, label: text.sections[key] };
                        })}
                    />
                    <ReadAge isReading={inbox.isReading} onRefresh={refresh} readAt={inbox.readAt} />
                    {isApproximate ? <Text style={{ ...SMALL, paddingHorizontal: 16 }}>{text.readyNote}</Text> : null}
                    <ReadNotice failure={isEarly ? undefined : inbox.failure} hasData={inbox.data !== undefined} host={label} />
                </>
            )}
            renderItem={({ item }) => (
                <Link asChild href={pullRequestHref(item)}>
                    <Pressable accessibilityRole="link" style={{ gap: 4, minHeight: 44, paddingHorizontal: 16, paddingVertical: 12 }}>
                        <Text numberOfLines={2} style={{ fontWeight: "600" }}>
                            {item.title}
                        </Text>
                        <Text style={SMALL}>
                            {[`${item.repository}#${String(item.number)}`, item.authorLogin, new Date(item.updatedAt).toLocaleDateString(), ...item.draft ? [text.draft] : []].join(" · ")}
                        </Text>
                    </Pressable>
                </Link>
            )}
        />
    );
};

/** Keyed by the signed-in account, so one account's pull requests never stay in screen state for the next. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function PullRequestsScreen() {
    const { user } = useAuth();

    return <Inbox key={user?.id ?? "none"} />;
}
