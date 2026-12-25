import unittest

from ingest.config import ConfigError, env_name, interpolate, load, parse_bool, parse_duration, parse_list


class InterpolateTests(unittest.TestCase):
    def test_plain_reference(self):
        self.assertEqual(interpolate("${HOME}/data", {"HOME": "/home/a"}), "/home/a/data")

    def test_fallback_is_used_when_unset(self):
        self.assertEqual(interpolate("${DIR:-data}/x", {}), "data/x")
        self.assertEqual(interpolate("${DIR:-data}/x", {"DIR": "d"}), "d/x")

    def test_unset_without_fallback_is_an_error(self):
        with self.assertRaises(ConfigError):
            interpolate("${MISSING}", {})

    def test_text_without_references_is_unchanged(self):
        self.assertEqual(interpolate("a $ b {c}", {}), "a $ b {c}")


class ParseTests(unittest.TestCase):
    def test_durations(self):
        self.assertEqual(parse_duration("500ms"), 0.5)
        self.assertEqual(parse_duration("15m"), 900)
        self.assertEqual(parse_duration("2h"), 7200)
        self.assertEqual(parse_duration("1.5"), 1.5)
        with self.assertRaises(ConfigError):
            parse_duration("soon")

    def test_booleans(self):
        self.assertTrue(parse_bool("Yes"))
        self.assertFalse(parse_bool("off"))
        with self.assertRaises(ConfigError):
            parse_bool("maybe")

    def test_lists(self):
        self.assertEqual(parse_list("a, b ,, c"), ["a", "b", "c"])
        self.assertEqual(parse_list('a, "b, c", d'), ["a", "b, c", "d"])
        self.assertEqual(parse_list(""), [])


class LoadTests(unittest.TestCase):
    def test_defaults(self):
        config = load("")
        self.assertEqual(config.get("pipeline", "batch_limit"), 50)
        self.assertEqual(config.get("schedule", "interval"), 900)
        self.assertEqual(config.get("schedule", "days"), ["mon", "tue", "wed", "thu", "fri"])
        self.assertEqual(config.get("retry", "delay"), 0.5)

    def test_file_values_and_environment(self):
        text = "[pipeline]\nbatch_limit = 10\nfields = a, b\n[source]\nkind = file\npath = ${DATA:-data}/in.jsonl\n"
        config = load(text, {"DATA": "/srv"})
        self.assertEqual(config.get("pipeline", "batch_limit"), 10)
        self.assertEqual(config.get("pipeline", "fields"), ["a", "b"])
        self.assertEqual(config.get("source", "path"), "/srv/in.jsonl")
        config = load(text, {"INGEST_PIPELINE_BATCH_LIMIT": "7"})
        self.assertEqual(config.get("pipeline", "batch_limit"), 7)

    def test_errors_name_the_place(self):
        for text, fragment in [("[nope]\nx = 1\n", "unknown section [nope]"), ("[pipeline]\nbatchsize = 1\n", "unknown key 'batchsize' in [pipeline]"), ("[pipeline]\nbatch_limit = many\n", "[pipeline] batch_limit"), ("[pipeline]\non_error = explode\n", "is not one of skip, stop")]:
            with self.assertRaises(ConfigError) as caught:
                load(text)
            self.assertIn(fragment, str(caught.exception))

    def test_env_names(self):
        self.assertEqual(env_name("pipeline", "batch_limit"), "INGEST_PIPELINE_BATCH_LIMIT")


if __name__ == "__main__":
    unittest.main()
