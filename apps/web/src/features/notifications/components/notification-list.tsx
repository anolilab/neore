"use client";

import { useLingui } from "@lingui/react/macro";
import type { NotificationOutcome } from "@neore/backend/notifications/validators";
import cn from "@neore/ui/utils/cn";
import {
    BellIcon,
    ChatCircleDotsIcon,
    CheckCircleIcon,
    DevicesIcon,
    DownloadSimpleIcon,
    FileArrowDownIcon,
    FlaskIcon,
    FlowArrowIcon,
    GitPullRequestIcon,
    HandIcon,
    HourglassIcon,
    KeyIcon,
    LightningIcon,
    ListChecksIcon,
    PlugIcon,
    QuestionIcon,
    RobotIcon,
    ShieldWarningIcon,
    SkipForwardCircleIcon,
    SparkleIcon,
    StopCircleIcon,
    TerminalWindowIcon,
    TrayArrowDownIcon,
    WarningCircleIcon,
} from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { ComponentType, FC, ReactNode } from "react";

import { linkOptions } from "../lib/link-target";
import type { NotificationType } from "../lib/notification-labels";
import useNotificationHeadline, { useNotificationBody, useNotificationSubject } from "../lib/notification-labels";
import { formatRelativeTime } from "../lib/relative-time";

export interface NotificationItem {
    _id: string;
    body?: string;
    createdAt: number;
    link?: string;
    outcome?: NotificationOutcome;
    read: boolean;
    title: string;
    type: NotificationType;
}

const TYPE_ICONS: Record<NotificationType, ComponentType<{ className?: string }>> = {
    archived_chats: TrayArrowDownIcon,
    ask_user: QuestionIcon,
    input_needed: HandIcon,
    chat_import: DownloadSimpleIcon,
    coding_agent: RobotIcon,
    command_ended: TerminalWindowIcon,
    connector_sign_in: PlugIcon,
    daily_brief: SparkleIcon,
    data_export: FileArrowDownIcon,
    device_paired: DevicesIcon,
    eval: FlaskIcon,
    pull_request_watch: GitPullRequestIcon,
    review_request: GitPullRequestIcon,
    secret_request: KeyIcon,
    sub_agent: FlowArrowIcon,
    task: ListChecksIcon,
    task_stuck: HourglassIcon,
    teammate_message: ChatCircleDotsIcon,
    tool_approval: ShieldWarningIcon,
    trigger: LightningIcon,
    usage_alert: BellIcon,
};

/** Red is for what failed alone. */
const OUTCOMES: Record<NotificationOutcome, { className: string; icon: ComponentType<{ className?: string }> }> = {
    failure: { className: "text-destructive", icon: WarningCircleIcon },
    skipped: { className: "text-muted-foreground", icon: SkipForwardCircleIcon },
    stopped: { className: "text-muted-foreground", icon: StopCircleIcon },
    success: { className: "text-success-foreground", icon: CheckCircleIcon },
    waiting: { className: "text-warning-foreground", icon: HandIcon },
};

interface NotificationListProps {
    emptyLabel?: ReactNode;
    items: ReadonlyArray<NotificationItem>;
    /** Called when an item is opened (its link followed, or clicked with no link). */
    onOpen: (item: NotificationItem) => void;
}

/**
 * Notifications as a list of links. Each row is ONE interactive element (the
 * link, or a button when there is nowhere to go), so keyboard and screen-reader
 * users get one stop per notification, named by its headline and subject.
 */
const NotificationList: FC<NotificationListProps> = ({ emptyLabel, items, onOpen }) => {
    const { i18n, t } = useLingui();
    const headline = useNotificationHeadline();
    const subject = useNotificationSubject();
    const body = useNotificationBody();

    if (items.length === 0) {
        return (
            <div className="text-muted-foreground flex flex-col items-center gap-2 px-4 py-8 text-center text-sm">
                <BellIcon aria-hidden="true" className="size-6 opacity-60" />
                <p>{emptyLabel ?? t`You're all caught up.`}</p>
            </div>
        );
    }

    return (
        <ul className="divide-border/50 divide-y">
            {items.map((item) => {
                const Icon = TYPE_ICONS[item.type] ?? BellIcon;
                const outcome = item.outcome && OUTCOMES[item.outcome];
                const time = formatRelativeTime(item.createdAt, i18n.locale);
                const text = body(item);
                const content = (
                    <>
                        <span className="relative mt-0.5 shrink-0">
                            <Icon aria-hidden="true" className="text-muted-foreground size-4" />
                            {outcome && (
                                <outcome.icon
                                    aria-hidden="true"
                                    className={cn("bg-background absolute -right-1.5 -bottom-1.5 size-3 rounded-full", outcome.className)}
                                />
                            )}
                        </span>
                        <span className="min-w-0 flex-1">
                            <span className={cn("block text-sm", item.read ? "text-muted-foreground" : "text-foreground font-medium")}>{headline(item)}</span>
                            <span className="text-muted-foreground block truncate text-xs">{subject(item)}</span>
                            {text && <span className="text-muted-foreground mt-0.5 line-clamp-3 block text-xs whitespace-pre-line">{text}</span>}
                            <span className="text-muted-foreground mt-0.5 block text-xs">
                                <time dateTime={new Date(item.createdAt).toISOString()}>{time}</time>
                                {!item.read && <span className="sr-only">{t`, unread`}</span>}
                            </span>
                        </span>
                        {!item.read && <span aria-hidden="true" className="bg-primary mt-1.5 size-2 shrink-0 rounded-full" />}
                    </>
                );
                const rowClass =
                    "hover:bg-surface-row-hover focus-visible:bg-surface-row-hover focus-visible:ring-ring flex w-full items-start gap-3 px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset";

                return (
                    <li key={item._id}>
                        {item.link ? (
                            <Link className={rowClass} onClick={() => onOpen(item)} {...linkOptions(item.link)}>
                                {content}
                            </Link>
                        ) : (
                            <button className={rowClass} onClick={() => onOpen(item)} type="button">
                                {content}
                            </button>
                        )}
                    </li>
                );
            })}
        </ul>
    );
};

export default NotificationList;
