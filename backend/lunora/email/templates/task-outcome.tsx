import { BaseEmail, EmailAction } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

interface TaskOutcomeEmailProps {
    title: string;
    url: string;
}

const TaskOutcomeEmail = ({ title, url }: TaskOutcomeEmailProps) => (
    <BaseEmail previewText={`${title} has finished`} title={title}>
        <Text style={styles.text}>This task has finished with a result.</Text>
        <EmailAction href={url}>Open it in Neore</EmailAction>
        <Text style={styles.quiet}>You can turn these emails off in your notification settings.</Text>
    </BaseEmail>
);

export default TaskOutcomeEmail;
