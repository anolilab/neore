import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { ComponentRef } from "react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AccessibilityInfo, findNodeHandle, Pressable, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { useIsAppActive } from "@/chat/use-app-active";
import { settleQuietly } from "@/offline/quietly";

import type { RetireText } from "./retire-text";
import { retireText, whyText } from "./retire-text";
import { giveBackWaiting } from "./stop-host-chat";
import { useIsNews } from "./use-is-news";

type Fate = ReturnOf<typeof api.acp.keep_one.getKeepPlan>[number];

interface KeepOneProps {
    announce: (message: string) => void;
    client: () => Pick<LunoraClient, "mutation" | "query">;
    isDisabled: boolean;
    /** The agent of the chat on screen, which is kept. */
    name: string;
    /** How an agent is named beside others. */
    nameOf: (chat: Fate) => string;
    threadId: string;
}

const fateText = ({ branch, reason, will }: Fate, text: RetireText): string => {
    switch (will) {
        case "archive": {
            return text.archive;
        }
        case "leave": {
            return `${text.leave} ${whyText(reason, text)}`;
        }
        case "nothing": {
            return `${text.nothing} ${whyText(reason, text)}`;
        }
        case "running": {
            return text.already;
        }
        default: {
            return branch === undefined ? text.remove : fill(text.removeOn, { branch });
        }
    }
};

/** What the question says, to tell whether it has changed. */
const saidOf = (plan: Fate[] | undefined): string | undefined => plan && JSON.stringify(plan.map(({ branch, reason, threadId, will }) => [threadId, will, reason, branch]));

const isOtherKept = (error: unknown): boolean => (error as { data?: { code?: unknown } } | null)?.data?.code === "OTHER_KEPT";

const Choice = ({ isDisabled, label, onPress }: { isDisabled: boolean; label: string; onPress: () => void }) => (
    <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: isDisabled }}
        disabled={isDisabled}
        onPress={onPress}
        style={{ alignSelf: "flex-start", justifyContent: "center", minHeight: 44, opacity: isDisabled ? 0.5 : 1, paddingRight: 16 }}
    >
        <Text style={{ fontWeight: "600" }}>{label}</Text>
    </Pressable>
);

/**
 * Keeps the chat on screen and gives up the others: what happens to each of the others, as the server judges it now, and then one request. Each of the others says in its own chat how it went.
 */
export const KeepOne = ({ announce, client, isDisabled, name, nameOf, threadId }: KeepOneProps) => {
    const text = retireText();
    const [plan, setPlan] = useState<Fate[]>();
    const [isBusy, setIsBusy] = useState(false);
    const [notice, setNotice] = useState<string>();
    // Answers at the press, so two presses before the next render ask once.
    const isPressed = useRef(false);
    const heading = useRef<ComponentRef<typeof Text>>(null);
    const isOpen = plan !== undefined;
    const isNews = useIsNews(saidOf(plan));
    const isInFront = useIsAppActive();
    const wasInFront = useRef(isInFront);

    // The question takes the place of the button that was pressed: a screen reader is taken to it, and reads on from there.
    useEffect(() => {
        const handle = isOpen ? findNodeHandle(heading.current) : null;

        if (typeof handle === "number") {
            AccessibilityInfo.setAccessibilityFocus(handle);
        }
    }, [isOpen]);

    // The question can have stood here for hours: what it says is read again. The server does no more than it said either way.
    const readAgain = useEffectEvent(async () => {
        const others = await client().query(api.acp.keep_one.getKeepPlan, { threadId });

        // Answered or closed since.
        if (isPressed.current || heading.current === null) {
            return;
        }

        setPlan(others);

        if (saidOf(others) !== saidOf(plan)) {
            announce(text.changedPlan);
        }
    });

    useEffect(() => {
        const cameBack = isInFront && !wasInFront.current;

        wasInFront.current = isInFront;

        if (cameBack && isOpen) {
            settleQuietly(readAgain());
        }
    }, [isInFront, isOpen]);

    const once = async (work: () => Promise<void>, failed: string): Promise<void> => {
        if (isPressed.current) {
            return;
        }

        isPressed.current = true;
        setIsBusy(true);
        setNotice(undefined);

        try {
            await work();
        } catch (error) {
            const said = isOtherKept(error) ? text.otherKept : failed;

            setNotice(said);
            announce(said);
        }

        isPressed.current = false;
        setIsBusy(false);
    };

    const ask = async (): Promise<void> => {
        await once(async () => {
            setNotice(text.looking);
            announce(text.looking);

            const others = await client().query(api.acp.keep_one.getKeepPlan, { threadId });

            if (others.length === 0) {
                setNotice(text.noneLeft);
                announce(text.noneLeft);
            } else {
                setNotice(undefined);
                setPlan(others);
            }
        }, text.unread);
    };

    const keep = async (others: Fate[]): Promise<void> => {
        await once(async () => {
            // As a Stop does: a message that waits in one of them would start its agent again.
            for (const { threadId: id, will } of others) {
                if (will !== "nothing") {
                    giveBackWaiting(id);
                }
            }

            // `onlineOnly`: what the person agreed to is what the others hold now.
            const shown = others.map(({ threadId: id, will }) => {
                return { threadId: id, will };
            });
            const fates = await client().mutation(api.acp.keep_one.keepOnly, { shown, threadId: threadId as Id<"threads"> }, { onlineOnly: true });
            const said = fates.some(({ will }) => will === "nothing") ? text.notAll : text.done;

            setPlan(undefined);
            setNotice(said);
            announce(said);
        }, text.lost);
    };

    const said = isNews ? text.changedPlan : notice;

    return (
        <View style={{ gap: 8 }}>
            {plan === undefined
                ? <Choice isDisabled={isDisabled || isBusy} label={text.keep} onPress={() => settleQuietly(ask())} />
                : (
                <>
                    <Text accessibilityRole="header" ref={heading} style={{ fontWeight: "600" }}>{fill(text.title, { name })}</Text>
                    <Text style={{ fontSize: 12 }}>{text.description}</Text>
                    {plan.map((other) => (
                        <View key={other.threadId}>
                            <Text>{nameOf(other)}</Text>
                            <Text style={{ fontSize: 12 }}>{fateText(other, text)}</Text>
                        </View>
                    ))}
                    <Text style={{ fontSize: 12 }}>{text.note}</Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                        <Choice isDisabled={isBusy} label={text.cancel} onPress={() => setPlan(undefined)} />
                        <Choice
                            isDisabled={isDisabled || isBusy || isNews || plan.every(({ will }) => will === "nothing" || will === "running")}
                            label={text.keep}
                            onPress={() => settleQuietly(keep(plan))}
                        />
                    </View>
                </>
                )}
            {said === undefined ? null : <Text style={{ fontSize: 12 }}>{said}</Text>}
        </View>
    );
};
