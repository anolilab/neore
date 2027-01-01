"use client";

import type { FC } from "react";

import ThreadList from "@/features/chat/thread-list/thread-list";
import ThreadListDock from "@/features/chat/thread-list/thread-list-dock";
import ThreadListHeader from "@/features/chat/thread-list/thread-list-header";
import AppSidebarPanel from "@/features/layout/components/app-sidebar-panel";

/** The chat's menu on a phone, for the pages that have no thread list beside them. A chunk of its own: only its button loads it. */
const PhoneMenu: FC = () => <AppSidebarPanel content={<ThreadList />} footer={<ThreadListDock />} header={<ThreadListHeader />} />;

export default PhoneMenu;
