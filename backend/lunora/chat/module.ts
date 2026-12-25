import { defineModule } from "lunorash/server";

export default defineModule({
    description:
        "Chat threads end to end: start/stream/execute, tools, sharing, tags, collections, pins, group chats, slides, local models and persistent streams, goals (run until a reviewer confirms).",
    tables: [
        "archivedChatRetention",
        "chatSnapshotBodies",
        "chatSnapshotSlots",
        "chatSnapshots",
        "groupChatSkillIndex",
        "groupChatSkills",
        "persistentChunks",
        "persistentStreams",
        "presentationSlides",
        "presentations",
        "requestedSecrets",
        "sentSecrets",
        "threadFollows",
        "threadGoals",
        "threadGuestLinks",
        "threadGuestMessages",
        "threadCollections",
        "threadPins",
        "threadTags",
        "toolApprovalRuns",
    ],
});
