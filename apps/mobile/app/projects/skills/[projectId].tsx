import { Stack, useLocalSearchParams } from "expo-router";

import { SKILL_CHOICE, skillChoiceText } from "@/projects/tool-choice/skill-choice";
import { ToolChoiceView } from "@/projects/tool-choice/tool-choice-view";

/** A project's "Skills": which of their skills its chats use, as the signed-in person chooses. */
const ProjectSkillsScreen = () => {
    const { projectId } = useLocalSearchParams<{ projectId: string }>();

    return (
        <>
            <Stack.Screen options={{ title: skillChoiceText().title }} />
            <ToolChoiceView key={projectId} projectId={projectId} source={SKILL_CHOICE} />
        </>
    );
};

export default ProjectSkillsScreen;
