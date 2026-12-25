//! What a presentation can make xberg do again and again. xberg reads the part
//! behind a chart or SmartArt frame once for every frame that shows it, and a
//! slide's speaker notes once for every slide that names them, so a small upload
//! that names one costly part many times spends the isolate's CPU limit.
//!
//! Checked before xberg sees the package, and without inflating a chart, a diagram
//! or a notes part: only the slides and relationship lists are read, and the size
//! of a part comes from the zip directory, past which the zip reader does not
//! inflate it.

use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    io::{BufReader, Cursor},
};

use quick_xml::{
    NsReader, XmlVersion,
    events::{BytesStart, Event},
    name::{Namespace, NamespaceResolver, ResolveResult},
};
use xberg::SecurityLimits;
use zip::ZipArchive;

/// The most chart and SmartArt frames one presentation may hold, all slides
/// together. The byte budget is what bounds the CPU spent on their parts; this
/// bounds what each frame costs by itself, far above a deck with a chart on every
/// slide.
pub(crate) const MAX_PART_FRAMES: usize = 4096;

/// The relationship types whose target xberg reads as a slide's speaker notes.
const NOTES_SLIDE: [&str; 2] = [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/notesSlide",
];

/// The namespace of the attributes that point at a part, transitional and strict.
const RELATIONSHIPS: [&str; 2] = [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
];

/// The package, with its entries under the names `by_name` finds them by. It is
/// not asked for one: a name that is not ASCII and names no entry sends it through
/// every entry, once for each time.
struct Package<'a> {
    archive: ZipArchive<Cursor<&'a [u8]>>,
    names: HashMap<String, usize>,
}

impl<'a> Package<'a> {
    fn new(archive: ZipArchive<Cursor<&'a [u8]>>) -> Self {
        let mut names = HashMap::with_capacity(archive.len());

        for (index, (raw, name)) in archive
            .file_names_raw()
            .zip(archive.file_names())
            .enumerate()
        {
            let Ok(name) = name else {
                continue;
            };

            // An entry written as the name wins over a CP437 one that reads as it,
            // and of those the first.
            if raw == name.as_bytes() {
                names.insert(name.into_owned(), index);
            } else {
                names.entry(name.into_owned()).or_insert(index);
            }
        }

        Self { archive, names }
    }
}

/// The most the charts, diagrams and notes of one presentation may reread, in bytes. A tighter
/// `SecurityLimits::max_archive_size` lowers it; a looser one does not raise it.
const MAX_REREAD_BYTES: u64 = 48 * 1024 * 1024;

/// What xberg does for one slide.
#[derive(Clone, Copy, Default)]
struct Cost {
    frames: usize,
    /// The bytes it decodes and inflates of the parts the slide names.
    bytes: u64,
}

/// Why `bytes` must not reach xberg. `Ok` also for what is no presentation, or
/// one xberg refuses by itself.
///
/// Refused are a package whose entries share bytes, one that lists a slide twice,
/// one with more than [`MAX_PART_FRAMES`] frames, and one whose frames and speaker
/// notes together read more than xberg may inflate of one archive.
pub fn check_presentation(bytes: &[u8], limits: &SecurityLimits) -> Result<(), &'static str> {
    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return Ok(());
    };

    // Past its entry limit xberg refuses the document, and every presentation
    // keeps its parts under `ppt/`.
    if archive.len() > limits.max_files_in_archive
        || !archive
            .file_names()
            .any(|name| name.is_ok_and(|name| name.starts_with("ppt/")))
    {
        return Ok(());
    }

    // Entries that share bytes make a small file decode them once for each, and
    // PowerPoint writes none.
    if entries_share_data(&mut archive) {
        return Err("presentation entries share data");
    }

    let mut package = Package::new(archive);
    let named: Vec<String> = package
        .archive
        .file_names()
        .filter_map(Result::ok)
        .filter(|name| name.starts_with("ppt/slides/slide") && name.ends_with(".xml"))
        .map(Cow::into_owned)
        .collect();
    // Its own budget: `max_archive_size` is what xberg may inflate of a whole archive, and a native
    // server raises that to 2 GiB. What the frames and notes of one deck may reread stays here.
    let max_bytes = (limits.max_archive_size as u64).min(MAX_REREAD_BYTES);
    let mut remaining = max_bytes;
    let listed = listed_slides(&mut package, &mut remaining)?;

    if listed.len() > limits.max_files_in_archive {
        return Err("presentation lists more slides than it may hold entries");
    }

    // xberg reads a slide as often as it is listed.
    if listed.iter().collect::<HashSet<_>>().len() != listed.len() {
        return Err("presentation lists a slide twice");
    }

    let mut counted: HashMap<&str, Cost> = HashMap::new();

    // xberg reads the slides the presentation lists, or every slide by its name
    // when it cannot read the list. Both must fit.
    for slides in [&listed, &named] {
        let mut total = Cost::default();

        for name in slides {
            let cost = match counted.get(name.as_str()) {
                Some(&cost) => cost,
                None => {
                    let cost = slide_cost(&mut package, name, &mut remaining)?;
                    counted.insert(name, cost);
                    cost
                }
            };

            total.frames += cost.frames;
            total.bytes = total.bytes.saturating_add(cost.bytes);

            if total.frames > MAX_PART_FRAMES {
                return Err("presentation holds too many chart and diagram frames");
            }

            if total.bytes > max_bytes {
                return Err("presentation reads too much chart, diagram and notes data");
            }
        }
    }

    Ok(())
}

/// Whether two of the entries that can be opened share bytes. Not
/// `has_overlapping_entries`: it fails as a whole on one unreadable header, where
/// xberg loses only that entry. The Word pass can skip on that; here it would
/// refuse the document.
fn entries_share_data(archive: &mut ZipArchive<Cursor<&[u8]>>) -> bool {
    let mut ranges = Vec::with_capacity(archive.len());

    for index in 0..archive.len() {
        if let Ok(entry) = archive.by_index_raw(index)
            && let Some(data) = entry.data_start()
        {
            ranges.push((
                entry.header_start(),
                data.saturating_add(entry.compressed_size()),
            ));
        }
    }

    ranges.sort_unstable();
    ranges.windows(2).any(|pair| pair[1].0 < pair[0].1)
}

/// The slides the presentation lists, as xberg reads the list.
fn listed_slides(
    package: &mut Package<'_>,
    remaining: &mut u64,
) -> Result<Vec<String>, &'static str> {
    let mut slides = Vec::new();

    each_element(
        package,
        "ppt/_rels/presentation.xml.rels",
        remaining,
        |element, _| {
            if element.local_name().as_ref() == "Relationship"
                && let Some(kind) = attribute(element, "Type")
                && kind.contains("slide")
                && !kind.contains("slideMaster")
                && let Some(target) = attribute(element, "Target")
            {
                let target = target.strip_prefix('/').unwrap_or(&target);

                slides.push(if target.starts_with("ppt/") {
                    target.to_owned()
                } else {
                    format!("ppt/{target}")
                });
            }
        },
    )?;

    Ok(slides)
}

/// The chart and SmartArt frames of the slide `name`, and what the parts it names
/// weigh.
fn slide_cost(
    package: &mut Package<'_>,
    name: &str,
    remaining: &mut u64,
) -> Result<Cost, &'static str> {
    let mut frames = 0;
    // The relationship id each frame shows, no further than the frame cap.
    let mut references: Vec<String> = Vec::new();

    // Elements by local name, so no spelling of a namespace hides a frame.
    each_element(package, name, remaining, |element, namespaces| {
        let wanted = match element.local_name().as_ref() {
            "chart" => "id",
            "relIds" => "dm",
            _ => return,
        };
        frames += 1;

        if frames <= MAX_PART_FRAMES {
            references.extend(reference(element, namespaces, wanted));
        }
    })?;

    // Read for a slide without frames too: xberg takes its notes from here.
    let (directory, file) = name.rsplit_once('/').unwrap_or(("", name));
    let mut targets = HashMap::new();
    let mut notes = None;

    each_element(
        package,
        &format!("{directory}/_rels/{file}.rels"),
        remaining,
        |element, _| {
            if element.local_name().as_ref() == "Relationship"
                && let Some(kind) = attribute(element, "Type")
                && let Some(id) = attribute(element, "Id")
                && let Some(target) = attribute(element, "Target")
            {
                if NOTES_SLIDE.contains(&kind.as_str())
                    && attribute(element, "TargetMode").is_none_or(|mode| mode == "Internal")
                {
                    notes = Some(target.clone());
                }

                targets.insert(id, target);
            }
        },
    )?;

    let mut bytes = notes.map_or(0, |target| reread_bytes(package, directory, &target));
    let mut weighed = HashMap::new();

    for id in &references {
        let shown = *weighed.entry(id).or_insert_with(|| {
            targets
                .get(id)
                .map_or(0, |target| reread_bytes(package, directory, target))
        });

        bytes = bytes.saturating_add(shown);
    }

    Ok(Cost { frames, bytes })
}

/// The relationship id xberg reads of a frame: its `wanted` attribute in the
/// relationships namespace. Transitional first, as xberg rewrites a strict
/// namespace to it.
fn reference(
    element: &BytesStart<'_>,
    namespaces: &NamespaceResolver,
    wanted: &str,
) -> Option<String> {
    let found = RELATIONSHIPS.iter().find_map(|relationships| {
        element
            .attributes()
            .with_checks(false)
            .filter_map(Result::ok)
            .find(|found| {
                found.key.local_name().as_ref() == wanted
                    && matches!(
                        namespaces.resolve_attribute(found.key).0,
                        ResolveResult::Bound(Namespace(uri)) if uri == *relationships
                    )
            })
    })?;

    found
        .normalized_value(XmlVersion::Implicit1_0)
        .ok()
        .map(Cow::into_owned)
}

/// What one read through `target` costs xberg: the path it resolves, and what the
/// part there, if any, decodes and inflates.
fn reread_bytes(package: &mut Package<'_>, directory: &str, target: &str) -> u64 {
    let part = resolve(directory, target).and_then(|path| {
        let index = *package.names.get(&path)?;
        let part = package.archive.by_index_raw(index).ok()?;

        Some(part.compressed_size().saturating_add(part.size()))
    });

    (target.len() as u64).saturating_add(part.unwrap_or(0))
}

/// The entry a slide's relationship `target` names, as xberg resolves it from the
/// slide's `directory`. `None` for one that leaves the package.
fn resolve(directory: &str, target: &str) -> Option<String> {
    let target = target.replace('\\', "/");
    let (directory, target) = match target.strip_prefix('/') {
        Some(from_root) => ("", from_root),
        None => (directory, target.as_str()),
    };
    let mut segments = Vec::new();

    for segment in directory.split('/').chain(target.split('/')) {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop()?;
            }
            _ => segments.push(segment),
        }
    }

    Some(segments.join("/"))
}

fn attribute(element: &BytesStart<'_>, name: &str) -> Option<String> {
    let found = element.try_get_attribute(name).ok()??;

    found
        .normalized_value(XmlVersion::Implicit1_0)
        .ok()
        .map(Cow::into_owned)
}

/// Calls `visit` for each element of the entry `name`, as far as it reads: a
/// missing or broken one gives xberg nothing either. `remaining` is what may still
/// be inflated, and an entry that declares more is refused unread.
fn each_element(
    package: &mut Package<'_>,
    name: &str,
    remaining: &mut u64,
    mut visit: impl FnMut(&BytesStart<'_>, &NamespaceResolver),
) -> Result<(), &'static str> {
    let Some(&index) = package.names.get(name) else {
        return Ok(());
    };
    let Ok(part) = package.archive.by_index(index) else {
        return Ok(());
    };

    *remaining = remaining
        .checked_sub(part.size())
        .ok_or("presentation slides inflate too far")?;

    let mut reader = NsReader::from_reader(BufReader::new(part));
    let mut buffer = Vec::new();

    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(element) | Event::Empty(element)) => {
                // xberg's parser decodes a character reference in a namespace name
                // and this one does not, so it could hide a frame.
                if element
                    .attributes()
                    .with_checks(false)
                    .filter_map(Result::ok)
                    .any(|found| {
                        found.key.as_namespace_binding().is_some() && found.value.contains("&#")
                    })
                {
                    return Err("presentation escapes a namespace name");
                }

                visit(&element, reader.resolver());
            }
            // Past the resolver's limits it stops, and xberg's parser does not.
            Err(quick_xml::Error::Namespace(_)) => {
                return Err("presentation namespaces cannot be followed");
            }
            Ok(Event::Eof) | Err(_) => break,
            Ok(_) => {}
        }

        buffer.clear();
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::test_fixtures::{chart_frame, deck, diagram_frame, docx};
    use super::*;

    const MIB: u64 = 1024 * 1024;

    fn limits() -> SecurityLimits {
        SecurityLimits {
            max_archive_size: 8 * MIB as usize,
            ..SecurityLimits::default()
        }
    }

    fn check(slides: &[String], extra: &[(&str, &str)]) -> Result<(), &'static str> {
        let listed: Vec<usize> = (1..=slides.len()).collect();

        check_listing(&listed, slides, extra)
    }

    fn check_listing(
        listed: &[usize],
        slides: &[String],
        extra: &[(&str, &str)],
    ) -> Result<(), &'static str> {
        let package = deck(listed, slides, extra).finish().unwrap().into_inner();

        check_presentation(&package, &limits())
    }

    const TOO_MANY: Result<(), &str> = Err("presentation holds too many chart and diagram frames");
    const TOO_MUCH: Result<(), &str> =
        Err("presentation reads too much chart, diagram and notes data");

    #[test]
    fn counts_chart_and_diagram_frames_of_all_slides_together() {
        let half = MAX_PART_FRAMES / 2;
        let diagrams = diagram_frame("rId2").repeat(half);
        let charts = chart_frame("rId3").repeat(half);

        assert_eq!(check(&[diagrams.clone(), charts.clone()], &[]), Ok(()));
        assert_eq!(
            check(&[diagrams, charts, chart_frame("rId3")], &[]),
            TOO_MANY
        );
    }

    #[test]
    fn keeps_a_report_with_a_chart_on_every_slide() {
        let slides = vec![chart_frame("rId3"); 300];

        assert_eq!(
            check(&slides, &[("ppt/charts/chart1.xml", "<chart/>")]),
            Ok(())
        );
    }

    #[test]
    fn counts_a_slide_the_presentation_does_not_list() {
        let frames = diagram_frame("rId2").repeat(MAX_PART_FRAMES + 1);

        assert_eq!(check_listing(&[1], &[String::new(), frames], &[]), TOO_MANY);
    }

    #[test]
    fn counts_frames_whatever_encoding_a_slide_declares() {
        let frames = diagram_frame("rId2").repeat(MAX_PART_FRAMES + 1);

        for encoding in [
            "UTF-16",
            "UTF-16LE",
            "UTF-16BE",
            "windows-1252",
            "Shift_JIS",
            "ISO-2022-JP",
            "GBK",
            "replacement",
            "hz-gb-2312",
        ] {
            let slide = format!(
                r#"<?xml version="1.0" encoding="{encoding}"?><p:sld xmlns:p="p">{frames}</p:sld>"#
            );

            assert_eq!(
                check_listing(&[1], &[], &[("ppt/slides/slide1.xml", &slide)]),
                TOO_MANY,
                "{encoding}"
            );
        }
    }

    #[test]
    fn refuses_a_slide_listed_twice() {
        assert_eq!(
            check_listing(&[1, 1], &[String::new()], &[]),
            Err("presentation lists a slide twice")
        );
    }

    #[test]
    fn a_raised_archive_limit_does_not_raise_the_reread_budget() {
        let part = " ".repeat(MIB as usize);
        let charts = [("ppt/charts/chart1.xml", part.as_str())];
        let slides = |frames: usize| {
            let listed = [1];

            deck(&listed, &[chart_frame("rId3").repeat(frames)], &charts)
                .finish()
                .unwrap()
                .into_inner()
        };
        let native = SecurityLimits {
            max_archive_size: 2 * 1024 * 1024 * 1024,
            ..SecurityLimits::default()
        };

        // 1 MiB a read: 40 reads fit in 48 MiB, 60 do not, whatever the archive limit says.
        assert_eq!(check_presentation(&slides(40), &native), Ok(()));
        assert_eq!(check_presentation(&slides(60), &native), TOO_MUCH);
        assert_eq!(
            check_presentation(&slides(60), &SecurityLimits::default()),
            TOO_MUCH
        );
    }

    #[test]
    fn weighs_a_part_once_for_each_frame_that_shows_it() {
        let part = " ".repeat(MIB as usize);
        let charts = [("ppt/charts/chart1.xml", part.as_str())];
        let diagrams = [("ppt/diagrams/data1.xml", part.as_str())];

        // Seven reads of a 1 MiB part fit in 8 MiB, eight do not.
        for (frame, extra) in [
            (chart_frame("rId3"), &charts),
            (diagram_frame("rId2"), &diagrams),
        ] {
            assert_eq!(check(&[frame.repeat(7)], extra), Ok(()));
            assert_eq!(check(&[frame.repeat(8)], extra), TOO_MUCH);
            assert_eq!(check(&[frame.repeat(4), frame.repeat(4)], extra), TOO_MUCH);
        }
    }

    #[test]
    fn weighs_the_notes_of_every_slide_that_names_them() {
        let part = " ".repeat(MIB as usize);
        let relationship = |kind: &str, mode: &str| {
            format!(
                r#"<Relationships><Relationship Id="rId1" Type="{kind}" Target="../notesSlides/notesSlide1.xml"{mode}/></Relationships>"#
            )
        };
        // Eight slides of one 1 MiB notes part are too much, seven are not.
        let check_slides = |slides: usize, rels: &str| {
            let paths: Vec<String> = (1..=slides)
                .map(|number| format!("ppt/slides/_rels/slide{number}.xml.rels"))
                .collect();
            let mut extra = vec![("ppt/notesSlides/notesSlide1.xml", part.as_str())];
            extra.extend(paths.iter().map(|path| (path.as_str(), rels)));
            let listed: Vec<usize> = (1..=slides).collect();

            check_listing(&listed, &[], &extra)
        };

        for kind in NOTES_SLIDE {
            for mode in ["", r#" TargetMode="Internal""#] {
                let rels = relationship(kind, mode);

                assert_eq!(check_slides(7, &rels), Ok(()));
                assert_eq!(check_slides(8, &rels), TOO_MUCH);
            }
        }

        // What xberg does not read as notes is not weighed.
        for rels in [
            relationship(NOTES_SLIDE[0], r#" TargetMode="External""#),
            relationship("urn:other/notesSlide", ""),
        ] {
            assert_eq!(check_slides(8, &rels), Ok(()));
        }
    }

    #[test]
    fn keeps_a_package_with_one_unreadable_header() {
        let mut package = deck(&[1], &[String::new()], &[("ppt/media/lost.bin", "x")])
            .finish()
            .unwrap()
            .into_inner();
        let header = (0..package.len())
            .find(|&at| {
                package[at..].starts_with(b"PK\x03\x04")
                    && package[at + 30..].starts_with(b"ppt/media/lost.bin")
            })
            .unwrap();

        package[header] = 0;

        assert_eq!(check_presentation(&package, &limits()), Ok(()));
    }

    /// A one-slide deck whose slide holds `chart` in a frame, with the
    /// relationships `rels` and the parts in `extra`.
    fn one_chart(chart: &str, rels: &str, extra: &[(&str, &str)]) -> Vec<u8> {
        let slide = format!(
            r#"<p:sld xmlns:p="p" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">{chart}</p:sld>"#
        );
        let mut parts = vec![
            ("ppt/slides/slide1.xml", slide.as_str()),
            ("ppt/slides/_rels/slide1.xml.rels", rels),
        ];
        parts.extend_from_slice(extra);

        deck(&[1], &[], &parts).finish().unwrap().into_inner()
    }

    fn chart_rels(target: &str) -> String {
        format!(
            r#"<Relationships><Relationship Id="rId3" Type="chart" Target="{target}"/></Relationships>"#
        )
    }

    #[test]
    fn weighs_only_the_reference_xberg_reads() {
        let part = " ".repeat(9 * MIB as usize);
        let extra = [("ppt/charts/chart1.xml", part.as_str())];
        let rels = chart_rels("../charts/chart1.xml");
        let check = |chart: &str| check_presentation(&one_chart(chart, &rels, &extra), &limits());

        for uri in RELATIONSHIPS {
            let chart = format!(r#"<c:chart xmlns:any="{uri}" any:id="rId3"/>"#);

            assert_eq!(check(&chart), TOO_MUCH, "{uri}");
        }

        // An `id` outside the relationships namespace names no part.
        for chart in [
            r#"<c:chart id="rId3"/>"#,
            r#"<c:chart xmlns:r="urn:other" r:id="rId3"/>"#,
        ] {
            assert_eq!(check(chart), Ok(()), "{chart}");
        }
    }

    #[test]
    fn refuses_namespaces_it_cannot_follow() {
        let escaped = r#"<c:chart xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relation&#115;hips" r:id="rId3"/>"#;
        let declarations: String = (0..200)
            .map(|n| format!(r#" xmlns:n{n}="urn:n""#))
            .collect();
        let crowded = format!("<c:chart{declarations}/>");

        for (chart, reason) in [
            (escaped, "presentation escapes a namespace name"),
            (&crowded, "presentation namespaces cannot be followed"),
        ] {
            assert_eq!(
                check_presentation(&one_chart(chart, "", &[]), &limits()),
                Err(reason)
            );
        }
    }

    #[test]
    fn weighs_a_long_target_once_for_each_frame() {
        let frames = chart_frame("rId3").repeat(100);
        let rels = chart_rels(&"x".repeat(MIB as usize));
        let package = deck(
            &[1],
            &[],
            &[
                (
                    "ppt/slides/slide1.xml",
                    &format!(
                        r#"<p:sld xmlns:p="p" xmlns:r="{}">{frames}</p:sld>"#,
                        RELATIONSHIPS[0]
                    ),
                ),
                ("ppt/slides/_rels/slide1.xml.rels", &rels),
            ],
        );

        assert_eq!(
            check_presentation(&package.finish().unwrap().into_inner(), &limits()),
            TOO_MUCH
        );
    }

    #[test]
    fn weighs_a_part_whose_name_is_not_utf8() {
        let part = " ".repeat(9 * MIB as usize);
        let chart = format!(r#"<c:chart xmlns:r="{}" r:id="rId3"/>"#, RELATIONSHIPS[0]);
        let mut package = one_chart(
            &chart,
            &chart_rels("../charts/ch\u{e4}rt.xml"),
            &[("ppt/charts/ch_rt.xml", &part)],
        );
        // 0x84 is CP437 for the same letter, in both headers of the entry.
        let places: Vec<usize> = (0..package.len())
            .filter(|&at| package[at..].starts_with(b"ppt/charts/ch_rt.xml"))
            .collect();

        assert_eq!(places.len(), 2);
        for at in places {
            package[at + "ppt/charts/ch".len()] = 0x84;
        }

        assert_eq!(check_presentation(&package, &limits()), TOO_MUCH);
    }

    #[test]
    fn stays_fast_on_a_frame_with_very_many_ids() {
        let ids: String = (0..100_000)
            .map(|n| format!(r#" x{n}:id="rId3""#))
            .collect();
        // A name that is not ASCII and names no entry, among many entries.
        let rels = chart_rels("../charts/ch\u{e4}rt.xml");
        let padding: Vec<String> = (0..9_990).map(|n| format!("ppt/media/{n}")).collect();
        let extra: Vec<(&str, &str)> = padding.iter().map(|path| (path.as_str(), "")).collect();
        let package = one_chart(&format!("<c:chart{ids}/>"), &rels, &extra);
        let started = std::time::Instant::now();

        assert_eq!(check_presentation(&package, &limits()), Ok(()));
        // Far above what it takes, far below one lookup for each id.
        assert!(started.elapsed().as_secs() < 5, "{:?}", started.elapsed());
    }

    #[test]
    fn stops_reading_slides_past_the_inflated_budget() {
        let filler = " ".repeat(5 * MIB as usize);

        assert_eq!(check(std::slice::from_ref(&filler), &[]), Ok(()));
        assert_eq!(
            check(&[filler.clone(), filler], &[]),
            Err("presentation slides inflate too far")
        );
    }

    #[test]
    fn refuses_entries_that_share_data() {
        let mut package = deck(&[1], &[String::new()], &[]);

        package
            .shallow_copy_file("ppt/slides/slide1.xml", "ppt/slides/slide2.xml")
            .unwrap();

        assert_eq!(
            check_presentation(&package.finish().unwrap().into_inner(), &limits()),
            Err("presentation entries share data")
        );
    }

    #[test]
    fn leaves_what_is_no_presentation_to_xberg() {
        assert_eq!(check_presentation(b"not a zip", &limits()), Ok(()));
        assert_eq!(check_presentation(&docx(&[]), &limits()), Ok(()));
    }

    #[test]
    fn resolves_a_target_as_xberg_does() {
        for (target, path) in [
            ("../diagrams/data1.xml", Some("ppt/diagrams/data1.xml")),
            (r"..\diagrams\data1.xml", Some("ppt/diagrams/data1.xml")),
            ("/ppt/diagrams/./data1.xml", Some("ppt/diagrams/data1.xml")),
            ("data1.xml/.", Some("ppt/slides/data1.xml")),
            ("../../../data1.xml", None),
        ] {
            assert_eq!(resolve("ppt/slides", target).as_deref(), path, "{target}");
        }
    }
}
