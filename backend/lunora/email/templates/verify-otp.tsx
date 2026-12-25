import { BaseEmail } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

const VerifyOTP = ({ code }: { code: string }) => (
    <BaseEmail previewText="Your verification code" title="Verify your email">
        <Text style={styles.text}>Enter this code to verify your email address:</Text>
        <code style={styles.code}>{code}</code>
        <Text style={styles.quiet}>If you didn&apos;t create an account, you can ignore this email.</Text>
    </BaseEmail>
);

export default VerifyOTP;
