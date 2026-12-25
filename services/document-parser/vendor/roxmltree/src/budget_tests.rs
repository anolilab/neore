//! Tests for the parsing budgets and the linear duplicate-attribute check
//! (see `PATCHES.md`).

use alloc::format;
use alloc::string::String;

use crate::{Document, Error, ParsingOptions};

fn dtd<'a>() -> ParsingOptions<'a> {
    ParsingOptions {
        allow_dtd: true,
        ..ParsingOptions::default()
    }
}

fn wide(count: usize) -> String {
    (0..count).map(|i| format!(" a{i}=''")).collect()
}

fn chain(depth: usize, leaves: usize) -> String {
    let mut s = String::new();
    for d in 0..depth {
        s.push_str(&format!("<e{d} xmlns:p{d}='u{d}'>"));
    }
    for _ in 0..leaves {
        s.push_str("<l xmlns:q='u'/>");
    }
    for d in (0..depth).rev() {
        s.push_str(&format!("</e{d}>"));
    }
    s
}

#[test]
fn rejects_a_duplicate_attribute_beyond_sixteen() {
    for count in [3, 16, 17, 40, 500] {
        let xml = format!("<e{} a{}='x'/>", wide(count), count / 2);
        let err = Document::parse(&xml).unwrap_err();
        assert!(
            matches!(&err, Error::DuplicatedAttribute(name, _) if *name == format!("a{}", count / 2)),
            "{count}: {err:?}"
        );
    }
}

#[test]
fn reports_the_same_position_with_and_without_the_set() {
    let small = "<e a='' b='' a=''/>";
    let large = format!("<e{} b='' a0=''/>", wide(30));
    assert!(matches!(
        Document::parse(small),
        Err(Error::DuplicatedAttribute(n, p)) if n == "a" && p.col == 14
    ));
    assert!(matches!(
        Document::parse(&large),
        Err(Error::DuplicatedAttribute(n, _)) if n == "a0"
    ));
}

#[test]
fn compares_attributes_by_namespace_uri_not_prefix() {
    // The same local name under two prefixes of one URI is a duplicate.
    let same = format!("<e xmlns:x='u' xmlns:y='u'{} x:n='' y:n=''/>", wide(20));
    assert!(matches!(
        Document::parse(&same),
        Err(Error::DuplicatedAttribute(n, _)) if n == "n"
    ));

    // The same local name under two URIs, or with and without a prefix, is not.
    let other = format!(
        "<e xmlns:x='u' xmlns:y='v'{} x:n='' y:n='' n=''/>",
        wide(20)
    );
    let doc = Document::parse(&other).unwrap();
    assert_eq!(doc.root_element().attributes().count(), 23);
}

#[test]
fn keeps_every_attribute_of_a_wide_element() {
    let xml = format!("<e{}/>", wide(2000));
    let doc = Document::parse(&xml).unwrap();
    let e = doc.root_element();
    assert_eq!(e.attributes().count(), 2000);
    assert_eq!(e.attribute("a1999"), Some(""));
}

#[test]
fn limits_the_attributes_of_one_element() {
    let at_limit = format!("<e{}/>", wide(4096));
    assert!(Document::parse(&at_limit).is_ok());

    let over = format!("<e{}/>", wide(4097));
    assert_eq!(
        Document::parse(&over).unwrap_err(),
        Error::AttributesPerElementLimitReached
    );

    let opt = ParsingOptions {
        attributes_per_element: 10,
        ..ParsingOptions::default()
    };
    assert!(Document::parse_with_options(&format!("<e{}/>", wide(10)), opt).is_ok());
    let opt = ParsingOptions {
        attributes_per_element: 10,
        ..ParsingOptions::default()
    };
    assert_eq!(
        Document::parse_with_options(&format!("<e{}/>", wide(11)), opt).unwrap_err(),
        Error::AttributesPerElementLimitReached
    );
}

#[test]
fn limits_the_namespace_declarations_of_one_element() {
    let declare =
        |count: usize| -> String { (0..count).map(|i| format!(" xmlns:p{i}='u{i}'")).collect() };
    assert!(Document::parse(&format!("<e{}/>", declare(4096))).is_ok());
    assert_eq!(
        Document::parse(&format!("<e{}/>", declare(4097))).unwrap_err(),
        Error::AttributesPerElementLimitReached
    );
}

#[test]
fn still_rejects_a_duplicated_namespace_past_sixteen() {
    let xml = format!(
        "<e{} xmlns:p3='other'/>",
        (0..30)
            .map(|i| format!(" xmlns:p{i}='u'"))
            .collect::<String>()
    );
    assert!(matches!(
        Document::parse(&xml),
        Err(Error::DuplicatedNamespace(n, _)) if n == "p3"
    ));
}

#[test]
fn shadowing_still_wins_with_many_own_declarations() {
    // 30 declarations on the child, one of which shadows the parent's `p0`.
    let own: String = (0..30).map(|i| format!(" xmlns:p{i}='child'")).collect();
    let xml = format!("<r xmlns:p0='parent' xmlns:z='z'><c{own}><p0:x/></c></r>");
    let doc = Document::parse(&xml).unwrap();
    let x = doc.descendants().find(|n| n.has_tag_name("x")).unwrap();
    assert_eq!(x.tag_name().namespace(), Some("child"));
    // The inherited `z` is copied once, the shadowed `p0` not at all.
    let c = x.parent().unwrap();
    assert_eq!(c.namespaces().count(), 31);
    assert_eq!(c.lookup_namespace_uri(Some("z")), Some("z"));
}

#[test]
fn refuses_nested_declarations_with_declaring_leaves() {
    // 1,500 nested declarations, then 10,000 leaves that declare one each:
    // 15 million namespace copies from about 400 KB.
    let xml = chain(1_500, 10_000);
    assert!(xml.len() < 600_000);
    assert_eq!(
        Document::parse(&xml).unwrap_err(),
        Error::NamespaceBudgetExceeded
    );
}

#[test]
fn the_namespace_budget_can_be_set() {
    let xml = chain(300, 100);
    assert!(Document::parse(&xml).is_ok());

    let opt = ParsingOptions {
        namespace_copies: Some(1_000),
        ..ParsingOptions::default()
    };
    assert_eq!(
        Document::parse_with_options(&xml, opt).unwrap_err(),
        Error::NamespaceBudgetExceeded
    );

    let opt = ParsingOptions {
        namespace_copies: Some(100_000_000),
        ..ParsingOptions::default()
    };
    assert!(Document::parse_with_options(&chain(1_500, 10_000), opt).is_ok());
}

#[test]
fn charges_long_prefix_lookups_in_a_deep_chain() {
    // No leaf declares anything, so nothing is copied; each leaf's prefix is the
    // outermost declaration, found after scanning every namespace in scope.
    let depth = 1_400;
    let mut xml = String::new();
    for d in 0..depth {
        xml.push_str(&format!("<e{d} xmlns:p{d}='u{d}'>"));
    }
    for _ in 0..60_000 {
        xml.push_str("<p0:l/>");
    }
    for d in (0..depth).rev() {
        xml.push_str(&format!("</e{d}>"));
    }
    assert_eq!(
        Document::parse(&xml).unwrap_err(),
        Error::NamespaceBudgetExceeded
    );
}

#[test]
fn does_not_charge_ordinary_namespace_use() {
    // An Office-style root: 40 namespaces, then many prefixed elements.
    let decls: String = (0..40).map(|i| format!(" xmlns:n{i}='u{i}'")).collect();
    let body = "<n39:p n39:val='1'><n39:r/></n39:p>".repeat(50_000);
    let xml = format!("<n0:root{decls}>{body}</n0:root>");
    assert!(Document::parse(&xml).is_ok());
}

fn entity_document(attributes: usize, references: usize) -> String {
    format!(
        "<!DOCTYPE r [<!ENTITY e \"<p{}/>\">]><r>{}</r>",
        wide(attributes),
        "&e;".repeat(references)
    )
}

#[test]
fn refuses_entities_that_expand_past_the_budget() {
    // A 20 KB element referenced 255 times at each of 40 places is 200 MB.
    let xml = entity_document(2_500, 12_000);
    assert!(xml.len() < 100_000 + 36_000);
    assert_eq!(
        Document::parse_with_options(&xml, dtd()).unwrap_err(),
        Error::EntityExpansionBudgetExceeded
    );
}

#[test]
fn the_entity_budget_can_be_set() {
    let xml = entity_document(100, 50);
    assert!(Document::parse_with_options(&xml, dtd()).is_ok());

    let opt = ParsingOptions {
        allow_dtd: true,
        entity_expansion_bytes: Some(1_000),
        ..ParsingOptions::default()
    };
    assert_eq!(
        Document::parse_with_options(&xml, opt).unwrap_err(),
        Error::EntityExpansionBudgetExceeded
    );
}

#[test]
fn charges_entity_expansion_in_attribute_values() {
    let big = "x".repeat(10_000);
    let xml = format!(
        "<!DOCTYPE r [<!ENTITY e '{big}'>]><r a='{}'/>",
        "&e;".repeat(1_000)
    );
    assert_eq!(
        Document::parse_with_options(&xml, dtd()).unwrap_err(),
        Error::EntityExpansionBudgetExceeded
    );
}

#[test]
fn charges_the_scan_for_a_declared_entity() {
    let mut xml = String::from("<!DOCTYPE r [");
    for i in 0..30_000 {
        xml.push_str(&format!("<!ENTITY n{i} 'x'>"));
    }
    xml.push_str("]><r>");
    xml.push_str(&"&n29999;".repeat(30_000));
    xml.push_str("</r>");
    assert_eq!(
        Document::parse_with_options(&xml, dtd()).unwrap_err(),
        Error::EntityExpansionBudgetExceeded
    );
}

#[test]
fn small_entities_read_as_before() {
    let xml =
        "<!DOCTYPE r [<!ENTITY e 'one &amp; two'><!ENTITY f '<b>&e;</b>'>]><r a='&e;'>&f;&f;</r>";
    let doc = Document::parse_with_options(xml, dtd()).unwrap();
    assert_eq!(doc.root_element().attribute("a"), Some("one & two"));
    assert_eq!(doc.descendants().filter(|n| n.has_tag_name("b")).count(), 2);
}

#[test]
fn the_budgets_have_a_message() {
    for err in [
        Error::AttributesPerElementLimitReached,
        Error::NamespaceBudgetExceeded,
        Error::EntityExpansionBudgetExceeded,
    ] {
        assert!(!format!("{err}").is_empty());
    }
}

#[test]
fn refuses_a_small_part_that_expands_to_more_than_a_megabyte() {
    // An entity of 1,000 empty elements (4 KB), referenced 1,500 times: a 10 KB part that
    // would expand to 6 MB and, at about 40 bytes of tree per byte, 240 MB.
    let xml = format!(
        "<!DOCTYPE r [<!ENTITY e '{}'>]><r>{}</r>",
        "<x/>".repeat(1_000),
        "&e;".repeat(1_500)
    );
    assert!(xml.len() < 10_000, "{}", xml.len());
    assert_eq!(
        Document::parse_with_options(&xml, dtd()).unwrap_err(),
        Error::EntityExpansionBudgetExceeded
    );

    // 200 references are 800 KB, under the budget.
    let xml = format!(
        "<!DOCTYPE r [<!ENTITY e '{}'>]><r>{}</r>",
        "<x/>".repeat(1_000),
        "&e;".repeat(200)
    );
    assert!(Document::parse_with_options(&xml, dtd()).is_ok());
}

#[test]
fn a_shared_namespace_budget_is_spent_across_documents() {
    // One document costs about a million copies and lookups.
    let xml = chain(500, 1_000);
    assert!(Document::parse(&xml).is_ok());

    crate::set_shared_namespace_budget(Some(4_000_000));
    let read = (0..10)
        .take_while(|_| Document::parse(&xml).is_ok())
        .count();
    assert!((2..=3).contains(&read), "{read}");
    // The pool is spent: every document gets 64,000 now.
    assert_eq!(
        Document::parse(&xml).unwrap_err(),
        Error::NamespaceBudgetExceeded
    );
    // A small document still reads, and an explicit budget ignores the pool.
    assert!(Document::parse("<a xmlns:p='u'><b xmlns:q='u'/></a>").is_ok());
    let opt = ParsingOptions {
        namespace_copies: Some(10_000_000),
        ..ParsingOptions::default()
    };
    assert!(Document::parse_with_options(&xml, opt).is_ok());

    crate::set_shared_namespace_budget(None);
    assert!(Document::parse(&xml).is_ok());
}
