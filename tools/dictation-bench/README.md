# dictation-bench

Measures on-device speech recognisers for the desktop app's dictation: the whisper.cpp helper it ships and the tinyasr helper
(`packages/dictation-tinyasr`), by the same code on the same recordings. `.github/workflows/dictation-bench.yml` runs it on every platform,
by hand or when a pull request changes one of the three.

- `samples.py` prepares the recordings, `bench.py` measures, `scoring.py` compares a text with what was said, `report.py` makes the tables, fails
  when a limit does not hold and names what was not checked. `guard.py` compares the helper with the engine alone, and `amounts.py` makes recordings of amounts for it (macOS). Each says in its head how it is run.
- `recordings/` are read by synthetic voices from the texts of `recordings.tsv`; `speak.py` makes them.
- `fleurs.tsv` names 270 clips of real speech, 30 for each of our nine languages, and `fleurs-amounts.tsv` 101 more in which somebody says a
  round thousand, with their texts and SHA-256. They are from the test set of [FLEURS](https://huggingface.co/datasets/google/fleurs)
  (Conneau et al., 2022, [arXiv:2205.12446](https://arxiv.org/abs/2205.12446)), licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The clips are fetched and changed only in their number format.

## The voices

Only voices whose licence allows passing their recordings on, and which were trained on speech that allows it too. Never commit a recording of a
system voice (macOS, Windows): their licences do not allow it. `amounts.py` uses one on your own Mac, for nothing that is kept.

The voices are of [Piper](https://huggingface.co/rhasspy/piper-voices) (the repository is MIT; `speak.py` pins its revision and each file's
SHA-256). The Piper program is under the GPL, which covers the program and not what it reads out.

| Language | Voice                 | Trained on                                                                                          | Begun from  |
| -------- | --------------------- | --------------------------------------------------------------------------------------------------- | ----------- |
| en       | en_US-ljspeech-medium | [LJ Speech](https://keithito.com/LJ-Speech-Dataset/), public domain                                 | nothing     |
| de       | de_DE-kerstin-medium  | [voice-datasets](https://github.com/OHF-Voice/voice-datasets), CC0                                  | hifi_tts_92 |
| es       | es_ES-davefx-medium   | voice-datasets, CC0                                                                                 | rdh         |
| fr       | fr_FR-siwis-medium    | [SIWIS](https://datashare.is.ed.ac.uk/handle/10283/2353), CC BY 4.0                                 | hifi_tts_92 |
| it       | it_IT-paola-medium    | voice-datasets, CC0                                                                                 | hifi_tts_92 |
| pl       | pl_PL-gosia-medium    | voice-datasets, CC0                                                                                 | hifi_tts_92 |
| pt       | pt_BR-faber-medium    | voice-datasets, CC0                                                                                 | hifi_tts_92 |
| ja       | ja_JP-kokoro-medium   | [Kokoro Speech Dataset](https://github.com/kaiidams/Kokoro-Speech-Dataset) (LibriVox readings), CC0 | rdh         |
| zh       | zh_CN-chaowen-medium  | voice-datasets, CC0                                                                                 | hifi_tts_92 |

The two base models were trained from scratch: hifi_tts_92 on [Hi-Fi TTS](https://www.openslr.org/109/) (Bakhturina et al., 2021, NVIDIA), CC BY
4.0, and rdh on [dutch-vl-tts](https://github.com/r-dh/dutch-vl-tts), CC0. Checked on 2026-12-30 in the model card of each voice.
