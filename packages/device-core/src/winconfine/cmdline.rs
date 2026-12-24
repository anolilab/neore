//! A Windows command line from a program and its arguments, quoted the way `CommandLineToArgvW` and the C runtime read it back.
//! The launcher builds the tool's line itself (it cannot use the standard library's `Command`), so the quoting is here, pure and
//! tested on every platform.

/// `argument` as one argument of a command line: always in double quotes, a quote inside it preceded by a backslash, and the
/// backslashes before a quote or before the closing quote doubled (a lone backslash elsewhere is itself).
pub fn quote(argument: &str) -> String {
    let mut out = String::with_capacity(argument.len() + 2);
    let mut backslashes = 0usize;

    out.push('"');

    for character in argument.chars() {
        match character {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            other => {
                out.extend(std::iter::repeat_n('\\', backslashes));
                out.push(other);
                backslashes = 0;
            }
        }
    }

    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');

    out
}

/// The line for `program` and `arguments`.
pub fn line(program: &str, arguments: &[String]) -> String {
    let mut line = quote(program);

    for argument in arguments {
        line.push(' ');
        line.push_str(&quote(argument));
    }

    line
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `CommandLineToArgvW` makes of one quoted argument: the reverse of [`quote`].
    fn unquote(text: &str) -> String {
        let inner = text
            .strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'))
            .unwrap();
        let characters: Vec<char> = inner.chars().collect();
        let mut out = String::new();
        let mut at = 0;

        while at < characters.len() {
            let mut slashes = 0;

            while characters.get(at) == Some(&'\\') {
                slashes += 1;
                at += 1;
            }

            if at == characters.len() {
                // Before the closing quote every backslash pair is one backslash.
                out.extend(std::iter::repeat_n('\\', slashes / 2));
            } else if characters.get(at) == Some(&'"') {
                out.extend(std::iter::repeat_n('\\', slashes / 2));
                // An even count before a quote would end the argument: `quote` never writes one inside.
                assert!(slashes % 2 == 1, "an unescaped quote inside {text:?}");
                out.push('"');
                at += 1;
            } else {
                out.extend(std::iter::repeat_n('\\', slashes));

                if let Some(character) = characters.get(at) {
                    out.push(*character);
                    at += 1;
                }
            }
        }

        out
    }

    #[test]
    fn plain_text_is_only_put_in_quotes() {
        assert_eq!(quote("hello"), "\"hello\"");
        assert_eq!(quote(""), "\"\"");
        assert_eq!(quote("two words"), "\"two words\"");
    }

    #[test]
    fn a_quote_is_escaped_and_the_backslashes_before_it_are_doubled() {
        assert_eq!(quote(r#"a"b"#), r#""a\"b""#);
        assert_eq!(quote(r#"a\"b"#), r#""a\\\"b""#);
        assert_eq!(quote(r"C:\dir\"), r#""C:\dir\\""#);
        assert_eq!(quote(r"C:\dir\file"), r#""C:\dir\file""#);
    }

    #[test]
    fn every_argument_reads_back_as_it_was_written() {
        for argument in [
            "",
            "a",
            "a b",
            r#"say "hi""#,
            r"C:\Program Files\tool\",
            r"\\server\share\",
            r#"\"#,
            r#"\\"#,
            r#"\""#,
            r#"x\\"y\z\"#,
            "tab\there",
            "ünï\u{1F4C1}",
            "-EncodedCommand",
            "VwByAGkAdABlAC0ATwB1AHQAcAB1AHQAIAAxAA==",
        ] {
            assert_eq!(unquote(&quote(argument)), argument, "{argument:?}");
        }
    }

    #[test]
    fn a_line_is_the_quoted_program_then_each_quoted_argument() {
        assert_eq!(
            line(
                r"C:\Program Files\PowerShell\7\pwsh.exe",
                &["-NoLogo".into(), "a b".into()]
            ),
            r#""C:\Program Files\PowerShell\7\pwsh.exe" "-NoLogo" "a b""#
        );
    }
}
