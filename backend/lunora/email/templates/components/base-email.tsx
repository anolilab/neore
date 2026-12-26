import type { ReactNode } from "react";

import type { EmailLocale } from "../../locale";
import { DEFAULT_EMAIL_LOCALE } from "../../locale";
import { fill } from "./copy";
import { darkModeCss } from "./dark-mode";
import { FRAME_COPY } from "./frame-copy";
import { Body, Button, Container, Head, Html, Img, Link, Preview, Section, Text } from "./primitives";
import { classes, styles } from "./styles";

export interface BaseEmailProperties {
    children: ReactNode;
    /** The language the mail is written in: the `lang` of the page, and the words of the frame. English when left out. */
    locale?: EmailLocale;
    /** The line an inbox shows after the subject. */
    previewText: string;
    title: ReactNode;
}

/** The site's own address for a path: the links in the footer and the picture of the mark. */
const pageUrl = (path: string): string => new URL(path, process.env.SITE_URL ?? "http://localhost:5173").href;

/** The white mark, twice its size, served from the web app's public files (`apps/web/public/images/email-mark.png`). */
export const MARK_PATH = "/images/email-mark.png";
const MARK_WIDTH = 34;
const MARK_HEIGHT = 20;

/**
 * Every email we send: our name on an ink band the width of the mail, what it is about, and who sent it.
 *
 * The title is a paragraph that says it is a heading, not an `<h1>`: the plain-text part turns every heading into capitals,
 * and that would rewrite a name or a task title somebody wrote.
 */
export const BaseEmail = ({ children, locale = DEFAULT_EMAIL_LOCALE, previewText, title }: BaseEmailProperties) => {
    const words = FRAME_COPY[locale];
    const legalLink = { ...styles.link, color: styles.footer.color };

    return (
        <Html lang={locale}>
            <Head>
                <meta content="light dark" name="color-scheme" />
                <meta content="light dark" name="supported-color-schemes" />
                {/* eslint-disable-next-line react/no-danger -- our own constant, and a `<style>` text must not be entity-escaped */}
                <style dangerouslySetInnerHTML={{ __html: darkModeCss }} />
            </Head>
            <Body className={classes.page} style={styles.main}>
                <Preview>{previewText}</Preview>
                <Section className={classes.band} style={styles.band}>
                    <Container style={styles.bandInner}>
                        <Text className={classes.brand} style={styles.brand}>
                            <Img alt="" height={MARK_HEIGHT} src={pageUrl(MARK_PATH)} style={styles.mark} width={MARK_WIDTH} />
                            Neore
                        </Text>
                    </Container>
                </Section>
                <Container style={styles.container}>
                    <Text aria-level={1} className={classes.ink} role="heading" style={styles.h1}>
                        {title}
                    </Text>
                    {children}
                    <Text className={`${classes.quiet} ${classes.line}`} style={styles.footer}>
                        {fill(words.footer, {
                            imprint: (
                                <Link className={classes.quiet} href={pageUrl("/impressum")} style={legalLink}>
                                    {words.imprint}
                                </Link>
                            ),
                            privacy: (
                                <Link className={classes.quiet} href={pageUrl("/datenschutz")} style={legalLink}>
                                    {words.privacy}
                                </Link>
                            ),
                        })}
                    </Text>
                </Container>
            </Body>
        </Html>
    );
};

/** A paragraph of the mail's text. */
export const EmailText = ({ children }: { children: ReactNode }) => (
    <Text className={classes.ink} style={styles.text}>
        {children}
    </Text>
);

/** A quieter line: what to do if the mail is not for you, who to ask. */
export const EmailQuiet = ({ children }: { children: ReactNode }) => (
    <Text className={classes.quiet} style={styles.quiet}>
        {children}
    </Text>
);

/** The one thing to do, and its address for a client that shows no button. */
export const EmailAction = ({ children, href, locale = DEFAULT_EMAIL_LOCALE }: { children: ReactNode; href: string; locale?: EmailLocale }) => (
    <>
        <Section style={{ margin: "24px 0 0" }}>
            <Button className={classes.action} href={href} style={styles.action}>
                {children}
            </Button>
        </Section>
        <Text className={classes.quiet} style={{ ...styles.quiet, wordBreak: "break-all" }}>
            {FRAME_COPY[locale].openAddress}{" "}
            <Link className={classes.quiet} href={href} style={{ ...styles.link, color: styles.quiet.color }}>
                {href}
            </Link>
        </Text>
    </>
);
