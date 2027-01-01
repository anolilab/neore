//! The recording: exactly what the app writes, 16 kHz mono 16-bit PCM in a WAV. Every size in it is checked before it is used.

use std::io::Read;

use crate::{Failure, SAMPLE_RATE};

/// Ten minutes: the longest recording the app makes.
pub const MAX_SECONDS: usize = 600;
const MAX_AUDIO_BYTES: usize = MAX_SECONDS * SAMPLE_RATE * 2;
/// What chunks other than the audio may add.
const MAX_OTHER_BYTES: usize = 64 * 1024;

/// Reads the WAV up to the end of the input, or up to the first byte that is too many.
pub fn read(input: &mut impl Read) -> Result<Vec<f32>, Failure> {
    let limit = MAX_AUDIO_BYTES + MAX_OTHER_BYTES;
    let mut bytes = Vec::new();

    input
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Failure::Audio)?;

    if bytes.len() > limit {
        return Err(Failure::AudioTooLong);
    }

    parse(&bytes)
}

/// One chunk's name and content, and what follows it.
type Chunk<'a> = (&'a [u8], &'a [u8], &'a [u8]);

fn next_chunk(bytes: &[u8]) -> Result<Chunk<'_>, Failure> {
    let (head, body) = bytes.split_at_checked(8).ok_or(Failure::Audio)?;
    let size = u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize;
    let (content, after) = body.split_at_checked(size).ok_or(Failure::Audio)?;

    // A chunk of an odd size is followed by one byte of padding.
    Ok((
        &head[..4],
        content,
        after.get(size % 2..).ok_or(Failure::Audio)?,
    ))
}

fn parse(bytes: &[u8]) -> Result<Vec<f32>, Failure> {
    let (riff, mut rest) = bytes.split_at_checked(12).ok_or(Failure::Audio)?;

    if &riff[..4] != b"RIFF" || &riff[8..] != b"WAVE" {
        return Err(Failure::Audio);
    }

    let mut format_seen = false;
    let mut audio = None;

    // To the very end, also behind the audio: a size that is too small leaves samples there that are no chunk.
    while !rest.is_empty() {
        let (name, content, after) = next_chunk(rest)?;

        match name {
            b"fmt " => format_seen = is_our_format(content),
            b"data" if !format_seen || audio.is_some() || !content.len().is_multiple_of(2) => {
                return Err(Failure::Audio);
            }
            b"data" => audio = Some(content),
            _ => {}
        }

        rest = after;
    }

    let audio = audio.ok_or(Failure::Audio)?;

    if audio.len() > MAX_AUDIO_BYTES {
        return Err(Failure::AudioTooLong);
    }

    Ok(audio
        .as_chunks()
        .0
        .iter()
        .map(|sample| f32::from(i16::from_le_bytes(*sample)) / 32_768.0)
        .collect())
}

fn is_our_format(chunk: &[u8]) -> bool {
    let Some(chunk) = chunk.get(..16) else {
        return false;
    };
    let short = |at: usize| u16::from_le_bytes([chunk[at], chunk[at + 1]]);
    let rate = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);

    // PCM, one channel, 16 kHz, 16 bits.
    short(0) == 1 && short(2) == 1 && rate as usize == SAMPLE_RATE && short(14) == 16
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav(channels: u16, rate: u32, bits: u16, claimed: u32, data: &[u8]) -> Vec<u8> {
        let mut out = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0".to_vec();

        out.extend(channels.to_le_bytes());
        out.extend(rate.to_le_bytes());
        out.extend((rate * u32::from(channels) * u32::from(bits) / 8).to_le_bytes());
        out.extend((channels * bits / 8).to_le_bytes());
        out.extend(bits.to_le_bytes());
        out.extend(b"data");
        out.extend(claimed.to_le_bytes());
        out.extend(data);
        out
    }

    #[test]
    fn reads_the_samples() {
        assert_eq!(
            read(&mut &wav(1, 16_000, 16, 4, &[0, 0x40, 0, 0x80])[..]),
            Ok(vec![0.5, -1.0])
        );
        assert_eq!(read(&mut &wav(1, 16_000, 16, 0, &[])[..]), Ok(vec![]));
    }

    #[test]
    fn passes_over_other_chunks() {
        let plain = wav(1, 16_000, 16, 2, &[0, 0x40]);
        let mut with_list = plain[..36].to_vec();

        with_list.extend(b"LIST\x03\0\0\0abc\0");
        with_list.extend(&plain[36..]);
        assert_eq!(read(&mut &with_list[..]), Ok(vec![0.5]));
    }

    #[test]
    fn refuses_a_broken_wav() {
        let good = wav(1, 16_000, 16, 4, &[0; 4]);

        for end in 0..good.len() {
            assert_eq!(read(&mut &good[..end]), Err(Failure::Audio), "cut at {end}");
        }

        for bad in [
            wav(2, 16_000, 16, 4, &[0; 4]),
            wav(1, 44_100, 16, 4, &[0; 4]),
            wav(1, 16_000, 8, 4, &[0; 4]),
            wav(1, 16_000, 16, 3, &[0; 4]),
            wav(1, 16_000, 16, u32::MAX, &[0; 4]),
            // Sizes that leave some or all of the audio out.
            wav(1, 16_000, 16, 0, &[1; 4]),
            wav(1, 16_000, 16, 2, &[1; 64]),
            b"RIFF\0\0\0\0WAVEdata\x02\0\0\0\0\0".to_vec(),
            vec![0xff; 4096],
        ] {
            assert_eq!(read(&mut &bad[..]), Err(Failure::Audio));
        }
    }

    #[test]
    fn stops_at_ten_minutes() {
        let most = vec![0; MAX_AUDIO_BYTES];
        let over = vec![0; MAX_AUDIO_BYTES + 2];

        assert_eq!(
            read(&mut &wav(1, 16_000, 16, most.len() as u32, &most)[..])
                .map(|samples| samples.len()),
            Ok(MAX_SECONDS * SAMPLE_RATE)
        );
        assert_eq!(
            read(&mut &wav(1, 16_000, 16, over.len() as u32, &over)[..]),
            Err(Failure::AudioTooLong)
        );
        assert_eq!(read(&mut std::io::repeat(0)), Err(Failure::AudioTooLong));
    }
}
