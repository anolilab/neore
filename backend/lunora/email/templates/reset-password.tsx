import { BaseEmail, EmailAction } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

const ResetPasswordEmail = ({ url }: { url: string }) => (
    <BaseEmail previewText="Reset your password" title="Reset your password">
        <Text style={styles.text}>Choose a new password for your account.</Text>
        <EmailAction href={url}>Choose a new password</EmailAction>
        <Text style={styles.quiet}>If you didn&apos;t ask for this, you can ignore this email. Your password stays as it is.</Text>
    </BaseEmail>
);

export default ResetPasswordEmail;
