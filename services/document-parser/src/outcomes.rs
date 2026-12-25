//! What became of each page of a paged read (native server): `succeeded`, `empty`, `degraded` or
//! `failed`. A caller that reads a 4,000-page scan needs to know which pages it can rely on, and a
//! page xberg drops without a word must not look like a blank one.
//!
//! - `failed`: xberg recorded an OCR failure for it that no other route recovered, or it is not
//!   among the pages xberg returned (a silent drop).
//! - `degraded`: text was read, but not well: OCR failed and another route recovered some text, the
//!   mean word confidence is under `MIN_PAGE_CONFIDENCE`, or more than `MAX_DOUBTFUL_SHARE` of the
//!   words have a confidence under `DOUBTFUL_CONFIDENCE`.
//! - `empty`: no text, and nothing went wrong (a blank page, a page of pictures).
//! - `succeeded`: the rest.
//!
//! The pages that are not `succeeded` are listed by number (at most `MAX_LISTED` of them) with a
//! fixed reason; the counts are always complete.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;
use xberg::{OcrElement, OcrPageFailure, PageContent};

/// Words under this recognition confidence (0 to 1) are doubtful: Tesseract's 60 on its 0 to 100 scale.
pub const DOUBTFUL_CONFIDENCE: f64 = 0.60;

/// A page with more than this share of doubtful words is `degraded` and carries a warning.
pub const MAX_DOUBTFUL_SHARE: f64 = 0.05;

/// A page whose mean word confidence is under this is `degraded` whatever its doubtful share.
pub const MIN_PAGE_CONFIDENCE: f64 = 0.60;

/// The most pages listed with their reason in one slice event.
pub const MAX_LISTED: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Succeeded,
    Empty,
    Degraded,
    Failed,
}

/// A page that is not `succeeded`, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Listed {
    pub page: u32,
    pub outcome: Outcome,
    pub reason: &'static str,
}

/// The outcomes of the pages of one read.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageOutcomes {
    pub succeeded: u32,
    pub empty: u32,
    pub degraded: u32,
    pub failed: u32,
    /// The pages that are not `succeeded`, by page number; the counts stay exact when there were more than `MAX_LISTED`.
    pub pages: Vec<Listed>,
}

impl PageOutcomes {
    /// An image xberg returned no page for, and no failure: it had no text, and its one frame is
    /// `empty` (not `dropped`). A TIFF's other frames are not counted by xberg then.
    pub fn textless_image(ocr: bool) -> Self {
        Self {
            empty: 1,
            pages: vec![Listed {
                page: 1,
                outcome: Outcome::Empty,
                reason: empty_reason(ocr),
            }],
            ..Self::default()
        }
    }

    /// The pages the outcomes cover.
    pub fn total(&self) -> u32 {
        self.succeeded + self.empty + self.degraded + self.failed
    }

    /// Moves every listed page number up by `by` (a slice's pages start at 1).
    pub fn offset(&mut self, by: u32) {
        for listed in &mut self.pages {
            listed.page += by;
        }
    }

    /// Whether some page had more than `MAX_DOUBTFUL_SHARE` doubtful words (the pages listed
    /// with those reasons: the list is cut at `MAX_LISTED`, which is more than any slice has).
    pub fn has_doubtful(&self) -> bool {
        self.pages
            .iter()
            .any(|listed| matches!(listed.reason, "doubtful_words" | "mostly_doubtful"))
    }
}

/// The share of words under the doubtful confidence, and the mean confidence, per page.
fn confidence_by_page(elements: &[OcrElement]) -> HashMap<u32, (f64, f64, usize)> {
    let mut words: BTreeMap<u32, (usize, usize, f64)> = BTreeMap::new();

    for element in elements
        .iter()
        .filter(|element| element.level == xberg::OcrElementLevel::Word)
        .filter(|element| !element.text.trim().is_empty())
    {
        let entry = words.entry(element.page_number).or_default();

        entry.0 += 1;
        entry.1 += usize::from(element.confidence.recognition < DOUBTFUL_CONFIDENCE);
        entry.2 += element.confidence.recognition;
    }

    words
        .into_iter()
        .map(|(page, (count, doubtful, sum))| {
            (
                page,
                (doubtful as f64 / count as f64, sum / count as f64, count),
            )
        })
        .collect()
}

/// Why a page with no text is `empty`.
const fn empty_reason(ocr: bool) -> &'static str {
    if ocr { "blank" } else { "not_read" }
}

/// The outcome of every page `1..=total`. Without `ocr` a page with no text was not read, which
/// is not the same as a blank one. (`total` is at least the largest page number seen).
pub fn classify(
    ocr: bool,
    total: usize,
    pages: &[PageContent],
    failures: &[OcrPageFailure],
    elements: &[OcrElement],
) -> PageOutcomes {
    let total = total
        .max(
            pages
                .iter()
                .map(|page| page.page_number as usize)
                .max()
                .unwrap_or(0),
        )
        .max(
            failures
                .iter()
                .map(|failure| failure.page as usize)
                .max()
                .unwrap_or(0),
        );
    let confidence = confidence_by_page(elements);
    let by_number: HashMap<u32, &PageContent> =
        pages.iter().map(|page| (page.page_number, page)).collect();
    let failed: HashSet<u32> = failures
        .iter()
        .filter(|failure| !failure.recovered)
        .map(|failure| failure.page)
        .collect();
    let recovered: HashSet<u32> = failures
        .iter()
        .filter(|failure| failure.recovered)
        .map(|failure| failure.page)
        .collect();
    let mut outcomes = PageOutcomes::default();

    for number in 1..=u32::try_from(total).unwrap_or(u32::MAX) {
        let (outcome, reason) = if failed.contains(&number) {
            (Outcome::Failed, "ocr_failed")
        } else if let Some(page) = by_number.get(&number) {
            let blank = page.content.trim().is_empty() || page.is_blank == Some(true);

            match confidence.get(&number) {
                _ if blank && !recovered.contains(&number) => (Outcome::Empty, empty_reason(ocr)),
                _ if recovered.contains(&number) => (Outcome::Degraded, "ocr_failed_recovered"),
                // Fewer than half the words are confident: a page turned a quarter, a photograph of a
                // wall, a scan in another script. Tesseract was not told which way up the page is.
                Some(&(doubtful, _, _)) if doubtful > 0.5 => (Outcome::Degraded, "mostly_doubtful"),
                Some(&(doubtful, _, _)) if doubtful > MAX_DOUBTFUL_SHARE => {
                    (Outcome::Degraded, "doubtful_words")
                }
                Some(&(_, mean, _)) if mean < MIN_PAGE_CONFIDENCE => {
                    (Outcome::Degraded, "low_confidence")
                }
                _ => (Outcome::Succeeded, ""),
            }
        } else {
            // xberg returned no entry for a page of the document.
            (Outcome::Failed, "dropped")
        };

        match outcome {
            Outcome::Succeeded => outcomes.succeeded += 1,
            Outcome::Empty => outcomes.empty += 1,
            Outcome::Degraded => outcomes.degraded += 1,
            Outcome::Failed => outcomes.failed += 1,
        }

        if outcome != Outcome::Succeeded && outcomes.pages.len() < MAX_LISTED {
            outcomes.pages.push(Listed {
                page: number,
                outcome,
                reason,
            });
        }
    }

    outcomes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(number: u32, text: &str) -> PageContent {
        serde_json::from_value(serde_json::json!({ "page_number": number, "content": text }))
            .unwrap()
    }

    fn word(page_number: u32, text: &str, confidence: f64) -> OcrElement {
        serde_json::from_value(serde_json::json!({
            "text": text,
            "geometry": { "type": "rectangle", "left": 0, "top": 0, "width": 1, "height": 1 },
            "confidence": { "recognition": confidence },
            "level": "word",
            "page_number": page_number,
        }))
        .unwrap()
    }

    #[test]
    fn counts_every_page_and_lists_the_ones_that_are_not_fine() {
        let pages = [page(1, "text"), page(2, "  "), page(3, "more")];
        let outcomes = classify(true, 3, &pages, &[], &[]);

        assert_eq!(
            (
                outcomes.succeeded,
                outcomes.empty,
                outcomes.degraded,
                outcomes.failed
            ),
            (2, 1, 0, 0)
        );
        assert_eq!(
            outcomes.pages,
            [Listed {
                page: 2,
                outcome: Outcome::Empty,
                reason: "blank"
            }]
        );
    }

    #[test]
    fn a_page_xberg_dropped_is_failed_and_not_empty() {
        let outcomes = classify(true, 4, &[page(1, "a"), page(4, "d")], &[], &[]);

        assert_eq!(
            (outcomes.succeeded, outcomes.empty, outcomes.failed),
            (2, 0, 2)
        );
        assert_eq!(
            outcomes
                .pages
                .iter()
                .map(|listed| (listed.page, listed.reason))
                .collect::<Vec<_>>(),
            [(2, "dropped"), (3, "dropped")]
        );
    }

    #[test]
    fn an_ocr_failure_is_failed_unless_another_route_recovered_text() {
        let failures = [
            OcrPageFailure {
                page: 1,
                error: "x".into(),
                recovered: false,
            },
            OcrPageFailure {
                page: 2,
                error: "x".into(),
                recovered: true,
            },
        ];
        let outcomes = classify(
            true,
            2,
            &[page(1, ""), page(2, "native text")],
            &failures,
            &[],
        );

        assert_eq!((outcomes.failed, outcomes.degraded), (1, 1));
        assert_eq!(outcomes.pages[0].reason, "ocr_failed");
        assert_eq!(outcomes.pages[1].reason, "ocr_failed_recovered");
    }

    #[test]
    fn doubtful_words_and_low_confidence_degrade_a_page() {
        let mut words = Vec::new();

        // Page 1: 1 of 10 words under 60: more than 5%.
        words.extend((0..9).map(|_| word(1, "ok", 0.95)));
        words.push(word(1, "hm", 0.40));
        // Page 2: 1 of 40 under 60: 2.5%, fine.
        words.extend((0..39).map(|_| word(2, "ok", 0.95)));
        words.push(word(2, "hm", 0.40));
        // Page 3: nothing doubtful but unsure on the whole (every word is 0.61..).
        words.extend((0..10).map(|_| word(3, "ok", 0.61)));

        let outcomes = classify(
            true,
            3,
            &[page(1, "t"), page(2, "t"), page(3, "t")],
            &[],
            &words,
        );

        assert_eq!((outcomes.succeeded, outcomes.degraded), (2, 1));
        assert_eq!(outcomes.pages[0].page, 1);
        assert_eq!(outcomes.pages[0].reason, "doubtful_words");
        assert!(outcomes.has_doubtful());
    }

    #[test]
    fn a_page_of_mostly_unsure_words_says_so() {
        let mut words: Vec<OcrElement> = (0..4).map(|_| word(1, "ok", 0.95)).collect();

        words.extend((0..6).map(|_| word(1, "x", 0.2)));

        let outcomes = classify(true, 1, &[page(1, "t")], &[], &words);

        assert_eq!(outcomes.pages[0].reason, "mostly_doubtful");
        assert!(outcomes.has_doubtful());
    }

    #[test]
    fn the_list_is_bounded_but_the_counts_are_not() {
        let outcomes = classify(true, MAX_LISTED + 50, &[], &[], &[]);

        assert_eq!(outcomes.failed as usize, MAX_LISTED + 50);
        assert_eq!(outcomes.pages.len(), MAX_LISTED);
    }

    #[test]
    fn page_numbers_move_with_the_slice() {
        let mut outcomes = classify(true, 2, &[page(1, "a")], &[], &[]);

        outcomes.offset(200);

        assert_eq!(outcomes.pages[0].page, 202);
    }

    #[test]
    fn an_image_without_text_has_an_empty_frame_and_without_ocr_it_was_not_read() {
        for (ocr, reason) in [(true, "blank"), (false, "not_read")] {
            let outcomes = PageOutcomes::textless_image(ocr);

            assert_eq!(
                (outcomes.empty, outcomes.failed, outcomes.total()),
                (1, 0, 1)
            );
            assert_eq!(outcomes.pages[0].reason, reason);
        }

        assert_eq!(
            classify(false, 1, &[page(1, "")], &[], &[]).pages[0].reason,
            "not_read"
        );
    }
}
