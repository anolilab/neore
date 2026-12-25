import { BaseEmail, EmailAction } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

const VerifyEmail = ({ url }: { url: string }) => (
    <BaseEmail previewText="Verify your email address" title="Verify your email">
        <Text style={styles.text}>Confirm that this address is yours.</Text>
        <EmailAction href={url}>Verify email address</EmailAction>
        <Text style={styles.quiet}>If you didn&apos;t create an account, you can ignore this email.</Text>
    </BaseEmail>
);

export default VerifyEmail;
