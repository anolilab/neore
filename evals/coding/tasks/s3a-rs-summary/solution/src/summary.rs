use std::fmt;

use crate::stats::{average_word_length, distinct_words, longest_word};
use crate::words::count_words;

pub struct Summary {
    pub words: usize,
    pub distinct: usize,
    pub longest: Option<String>,
    pub average: f64,
}

pub fn summarize(text: &str) -> Summary {
    Summary {
        words: count_words(text),
        distinct: distinct_words(text),
        longest: longest_word(text),
        average: average_word_length(text),
    }
}

impl fmt::Display for Summary {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "words={} distinct={} longest={} avg={:.2}", self.words, self.distinct, self.longest.as_deref().unwrap_or("-"), self.average)
    }
}
