//! From a recording to its text: the language, the recognition, and a second look at every stretch where speech was heard and too few
//! words came out.

use tinyasr::{DEFAULT_BEAM, DEFAULT_CONTEXT_SCORE, Models, Transcription, Word, lid};

use crate::cover::{self, LEFT_OUT, Span};
use crate::languages::Language;
use crate::models::Folder;
use crate::place::{Side, is_sayable, placed};
use crate::request::{Request, Spoken};
use crate::{Failure, SAMPLE_RATE};

/// The probability from which the detected language is taken. `guard.py` measures what is right and wrong below and above it; the README
/// has the numbers.
const SURE: f32 = 0.25;
/// Speech, in seconds, that a second listen to a stretch without words has to hear and the first did not, before the stretch is recognised
/// again.
const HEARD: f32 = 0.5;
/// The search that keeps one hypothesis. In Rust the library takes the number as it is: 0 is this one too, not its default.
pub const NARROW: usize = 1;
/// The engine's own choice, right more often and at times wrong about a whole sentence.
pub const WIDE: usize = DEFAULT_BEAM;

/// How a stretch is recognised again: the width of the search and the silence before it, in seconds. What the engine leaves out depends
/// on both and on what else it hears, so each way is tried until one covers the speech.
const OTHER_WAYS: [(usize, f32); 3] = [(NARROW, 0.0), (NARROW, 0.5), (WIDE, 1.0)];

/// The peak a quiet recording is raised to, and the most it is raised: more would make speech of the noise of an empty room.
const USUAL_PEAK: f32 = 0.5;
const MOST_GAIN: f32 = 30.0;

#[derive(Debug, Default)]
pub struct Text {
    /// None when nobody spoke.
    pub language: Option<&'static Language>,
    /// How sure the detection was; None when the language was given or nobody spoke.
    pub probability: Option<f32>,
    pub pieces: Vec<Vec<Word>>,
    /// Stretches whose words another pass found.
    pub repaired: usize,
    /// Stretches of speech that no pass gave enough words for. The caller should say so.
    pub missing: Vec<Span>,
}

/// The models of one recognition. With a language in the request everything is loaded by `new`, before the audio is there.
pub struct Recogniser<'a> {
    folder: &'a Folder,
    request: &'a Request,
    listener: lid::Model,
    models: Option<Models>,
}

impl<'a> Recogniser<'a> {
    pub fn new(folder: &'a Folder, request: &'a Request) -> Result<Recogniser<'a>, Failure> {
        let models = match &request.spoken {
            Spoken::Known(language) => Some(folder.recogniser(language)?),
            Spoken::OneOf { candidates, .. } => {
                candidates
                    .iter()
                    .try_for_each(|language| folder.has(language))?;
                None
            }
        };

        Ok(Recogniser {
            folder,
            request,
            listener: folder.listener()?,
            models,
        })
    }

    pub fn recognise(&self, audio: Vec<f32>) -> Result<Text, Failure> {
        self.with_pass(audio, |pass, speech| pass.checked(speech))
    }

    /// The engine's own text, unchecked: what the check is measured against.
    pub fn engine_alone(&self, audio: Vec<f32>, beam: usize) -> Result<Text, Failure> {
        self.with_pass(audio, |pass, _| {
            Ok(Text {
                pieces: pass.words((0.0, pass.end()), beam, 0.0)?,
                ..Text::default()
            })
        })
    }

    fn with_pass(
        &self,
        mut audio: Vec<f32>,
        run: impl FnOnce(Pass, Vec<Span>) -> Result<Text, Failure>,
    ) -> Result<Text, Failure> {
        make_louder(&mut audio);

        let speech = self.speech(&audio)?;

        // The engine can write a word for silence.
        if speech.is_empty() {
            return Ok(Text::default());
        }

        let (language, probability) = match &self.request.spoken {
            Spoken::Known(language) => (*language, None),
            Spoken::OneOf {
                candidates,
                fallback,
            } => self.detect(&audio, candidates, *fallback)?,
        };
        let loaded;
        let models = match &self.models {
            Some(models) => models,
            None => {
                loaded = self.folder.recogniser(language)?;
                &loaded
            }
        };
        let text = run(
            Pass {
                listener: self,
                models,
                language,
                audio: &audio,
            },
            speech,
        )?;

        Ok(Text {
            language: Some(language),
            probability,
            ..text
        })
    }

    /// The stretches where somebody speaks.
    pub fn speech(&self, audio: &[f32]) -> Result<Vec<Span>, Failure> {
        let seconds = |sample: usize| sample as f32 / SAMPLE_RATE as f32;
        let ranges = self.listener.speech_ranges(audio).ok_or(Failure::Engine)?;

        Ok(ranges
            .into_iter()
            .map(|(from, to)| (seconds(from), seconds(to)))
            .collect())
    }

    fn detect(
        &self,
        audio: &[f32],
        candidates: &[&'static Language],
        fallback: Option<&'static Language>,
    ) -> Result<(&'static Language, Option<f32>), Failure> {
        let codes: Vec<&str> = candidates.iter().map(|language| language.code).collect();
        let (code, probability) = self.listener.detect(audio, &codes).ok_or(Failure::Engine)?;
        let heard = Language::find(&code).ok_or(Failure::Engine)?;

        if !(0.0..=1.0).contains(&probability) {
            return Err(Failure::Engine);
        }

        Ok((
            fallback.filter(|_| probability < SURE).unwrap_or(heard),
            Some(probability),
        ))
    }
}

/// A quiet recording at the level the engine knows. From a tenth of the usual level on it writes wrong words and leaves out others.
fn make_louder(audio: &mut [f32]) {
    let peak = audio
        .iter()
        .fold(0.0f32, |peak, sample| peak.max(sample.abs()));

    if peak > 0.0 && peak < USUAL_PEAK {
        let gain = (USUAL_PEAK / peak).min(MOST_GAIN);

        audio.iter_mut().for_each(|sample| *sample *= gain);
    }
}

struct Pass<'a> {
    listener: &'a Recogniser<'a>,
    models: &'a Models,
    language: &'static Language,
    audio: &'a [f32],
}

impl Pass<'_> {
    fn end(&self) -> f32 {
        self.audio.len() as f32 / SAMPLE_RATE as f32
    }

    /// The words of a stretch, dated in the whole recording.
    fn words(&self, span: Span, beam: usize, silence: f32) -> Result<Vec<Vec<Word>>, Failure> {
        let mut pass = Transcription::new(self.models, self.language.code, beam)
            .map_err(|_| Failure::Engine)?;
        let words: Vec<&str> = self
            .listener
            .request
            .words
            .iter()
            .map(String::as_str)
            .collect();
        let quiet = vec![0.0; (silence * SAMPLE_RATE as f32) as usize];
        let shift = span.0 - silence;

        pass.set_context_phrases(&words, DEFAULT_CONTEXT_SCORE);
        pass.push(&quiet);
        pass.push(cover::samples(self.audio, span));
        pass.finish();

        let mut pieces: Vec<Vec<Word>> = pass.filter(|piece| !piece.is_empty()).collect();

        for word in pieces.iter_mut().flatten() {
            word.start = (word.start + shift).max(span.0);
            word.end = (word.end + shift).max(span.0);
        }

        Ok(pieces)
    }

    fn checked(&self, mut speech: Vec<Span>) -> Result<Text, Failure> {
        let mut pieces = self.words((0.0, self.end()), WIDE, 0.0)?;
        let mut words = pieces.concat();
        let mut repaired = 0;
        let mut at = 0;

        // Every place a word can be missing from: before each word and after the last. What is put in is not looked at again.
        while at <= words.len() {
            let gap = cover::between(&words, at, self.end());

            if gap.1 - gap.0 >= HEARD {
                // The engine's own voice detection can have missed a voice, which a fresh listen to the stretch alone hears.
                let heard: Vec<Span> = self
                    .listener
                    .speech(cover::samples(self.audio, gap))?
                    .into_iter()
                    .map(|(from, to)| (from + gap.0, to + gap.0))
                    .collect();
                let new: f32 = heard
                    .iter()
                    .map(|&(from, to)| to - from - cover::overlap(&speech, (from, to)))
                    .sum();

                if new >= HEARD {
                    speech = cover::joined(speech, &heard);
                }

                if new >= HEARD || cover::overlap(&speech, gap) > LEFT_OUT {
                    let mut found = self.left_out(&pieces, at, gap, &speech, &heard)?;

                    if !found.is_empty() {
                        let next = at + found.len();

                        found[0].join = !self.language.spaces;

                        insert(&mut pieces, at, found);
                        words = pieces.concat();
                        repaired += 1;
                        at = next;
                    }
                }
            }

            at += 1;
        }

        let missing = (0..=words.len())
            .map(|at| cover::between(&words, at, self.end()))
            .filter(|gap| cover::overlap(&speech, *gap) > LEFT_OUT)
            .map(|gap| cover::trimmed(&speech, gap))
            .collect();

        Ok(Text {
            pieces,
            repaired,
            missing,
            ..Text::default()
        })
    }

    /// The words for the gap before word `at`, from the first way that leaves no speech of it without words. Empty when there is none whose
    /// place is certain.
    fn left_out(
        &self,
        pieces: &[Vec<Word>],
        at: usize,
        gap: Span,
        speech: &[Span],
        heard: &[Span],
    ) -> Result<Vec<Word>, Failure> {
        let words = pieces.concat();
        let (before, after) = (at.checked_sub(1).map(|at| &words[at]), words.get(at));
        let edge = |is_clear: bool| if is_clear { Side::Clear } else { Side::Blurred };
        // The voice detection leaves room around what it hears, so speech that does not reach the edge has silence before it.
        let (first, last) = (
            heard.first().map_or(gap.0, |span| span.0),
            heard.last().map_or(gap.1, |span| span.1),
        );
        let alone_before =
            edge(before.is_none_or(|word| first > gap.0.max(cover::soonest_end(word))));
        let alone_after = edge(after.is_none() || last < gap.1);
        // The sentences beside the gap whole, as the first pass cut them: then the pass can hear the words there again.
        let (from, to) = around(pieces, at, self.end());
        let with_before = before.map_or(alone_before, Side::Word);
        let with_after = after.map_or(alone_after, Side::Word);
        // Alone it ends with the speech and not with the gap: a word begins a little before the time it is given.
        let windows = [
            ((first, last), alone_before, alone_after),
            ((from, to), with_before, with_after),
            ((first, to), alone_before, with_after),
            ((from, last), with_before, alone_after),
        ];

        for (span, before, after) in windows {
            if matches!(before, Side::Blurred) || matches!(after, Side::Blurred) {
                continue;
            }

            for (beam, silence) in OTHER_WAYS {
                let again = self.words(span, beam, silence)?.concat();
                let found = placed(&again, before, after);
                let covers = (0..=found.len())
                    .all(|at| cover::overlap(speech, within(found, at, gap)) <= LEFT_OUT);

                if covers && is_sayable(found, speech, gap) {
                    return Ok(found.to_vec());
                }
            }
        }

        Ok(Vec::new())
    }
}

/// The stretch between two words that were put into a gap, or between one of them and the gap's edge.
fn within(found: &[Word], at: usize, gap: Span) -> Span {
    let from = if at == 0 { gap.0 } else { found[at - 1].end };
    let to = found.get(at).map_or(gap.1, |word| word.start);

    (from, to.max(from))
}

/// From the start of the sentence before the gap to the end of the one after it. The first pass cuts sentences at pauses.
fn around(pieces: &[Vec<Word>], at: usize, end: f32) -> Span {
    let mut count = 0;
    let mut around = (0.0, end);

    for piece in pieces {
        let (first, last) = (count, count + piece.len());

        if first < at {
            around.0 = piece[0].start;
        }
        if last > at {
            around.1 = piece[piece.len() - 1].end;
            break;
        }
        count = last;
    }

    around
}

/// Puts words before word `at`: into the sentence it stands in the middle of, else as a sentence of their own.
fn insert(pieces: &mut Vec<Vec<Word>>, at: usize, words: Vec<Word>) {
    let mut left = at;

    for place in 0..pieces.len() {
        if left == 0 {
            pieces.insert(place, words);

            return;
        }
        if left < pieces[place].len() {
            pieces[place].splice(left..left, words);

            return;
        }
        left -= pieces[place].len();
    }

    pieces.push(words);
}
