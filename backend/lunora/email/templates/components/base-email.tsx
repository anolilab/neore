import type { ReactNode } from "react";

import { Body, Button, Container, Head, Heading, Html, Link, Preview, Section, Text } from "./primitives";
import { styles } from "./styles";

export interface BaseEmailProperties {
    children: ReactNode;
    /** The line an inbox shows after the subject. */
    previewText: string;
    title: ReactNode;
}

/** Every email we send: our name, what it is about, and who sent it. */
export const BaseEmail = ({ children, previewText, title }: BaseEmailProperties) => {
    const pageUrl = (path: string): string => new URL(path, process.env.SITE_URL ?? "http://localhost:5173").href;

    return (
        <Html>
            <Head />
            <Body style={styles.main}>
                <Preview>{previewText}</Preview>
                <Container style={styles.container}>
                    <Text style={styles.name}>Neore</Text>
                    <Heading style={styles.h1}>{title}</Heading>
                    {children}
                    <Text style={styles.footer}>
                        Sent by Neore.{" "}
                        <Link href={pageUrl("/datenschutz")} style={{ ...styles.link, color: styles.footer.color }}>
                            Privacy
                        </Link>
                        {" and "}
                        <Link href={pageUrl("/impressum")} style={{ ...styles.link, color: styles.footer.color }}>
                            imprint
                        </Link>
                    </Text>
                </Container>
            </Body>
        </Html>
    );
};

/** The one thing to do, and its address for a client that shows no button. */
export const EmailAction = ({ children, href }: { children: ReactNode; href: string }) => (
    <>
        <Section style={{ margin: "24px 0 0" }}>
            <Button href={href} style={styles.action}>
                {children}
            </Button>
        </Section>
        <Text style={{ ...styles.quiet, wordBreak: "break-all" }}>
            Or open this address:{" "}
            <Link href={href} style={{ ...styles.link, color: styles.quiet.color }}>
                {href}
            </Link>
        </Text>
    </>
);
