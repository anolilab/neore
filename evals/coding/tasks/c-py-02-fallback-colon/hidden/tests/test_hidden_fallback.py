import unittest

from ingest.config import ConfigError, interpolate, load
from ingest.errors import SinkError, SourceError
from ingest.sinks import JsonlSink, expand_path
from ingest.sources import HttpSource, expand_url


class HiddenFallbackTests(unittest.TestCase):
    def test_config_fallback_may_hold_colons(self):
        self.assertEqual(interpolate("${URL:-http://localhost:9000/feed}", {}), "http://localhost:9000/feed")
        self.assertEqual(interpolate("${DIR:-C:/data}/x", {}), "C:/data/x")
        self.assertEqual(interpolate("${A:-a:b:c}", {}), "a:b:c")

    def test_config_fallback_may_be_empty_or_hold_dashes(self):
        self.assertEqual(interpolate("x${A:-}y", {}), "xy")
        self.assertEqual(interpolate("${A:--1}", {}), "-1")
        self.assertEqual(interpolate("${A:-b-c d}", {}), "b-c d")

    def test_the_variable_wins_over_the_fallback(self):
        self.assertEqual(interpolate("${URL:-http://x:1}", {"URL": "http://real"}), "http://real")
        self.assertEqual(interpolate("${URL:-http://x:1}", {"URL": ""}), "")

    def test_several_references_in_one_value(self):
        self.assertEqual(interpolate("${H:-localhost}:${P:-80}/${PATH_PART:-a:b}", {"P": "8080"}), "localhost:8080/a:b")

    def test_a_fallback_ends_at_the_first_closing_brace(self):
        self.assertEqual(interpolate("${A:-b}c}", {}), "bc}")

    def test_unset_without_a_fallback_is_still_an_error(self):
        with self.assertRaises(ConfigError) as caught:
            interpolate("${MISSING}", {})
        self.assertEqual(str(caught.exception), "the variable MISSING is not set")

    def test_settings_files_use_it(self):
        config = load("[source]\nkind = http\nurl = ${FEED:-http://h:1/p?a=b:c}\n[sink]\npath = ${OUT:-d:/x}/e.jsonl\n", {})
        self.assertEqual(config.get("source", "url"), "http://h:1/p?a=b:c")
        self.assertEqual(config.get("sink", "path"), "d:/x/e.jsonl")
        self.assertEqual(load("[source]\nurl = ${FEED:-http://h:1}\n", {"FEED": "http://other"}).get("source", "url"), "http://other")

    def test_source_addresses(self):
        self.assertEqual(expand_url("${BASE:-http://localhost:9000}/feed", {}), "http://localhost:9000/feed")
        self.assertEqual(expand_url("${BASE:-http://localhost:9000}/feed", {"BASE": "https://prod"}), "https://prod/feed")
        self.assertEqual(expand_url("${A:-}x", {}), "x")
        with self.assertRaises(SourceError):
            expand_url("${NOPE}", {})
        self.assertEqual(HttpSource("${BASE:-http://h:7}/f", lambda u, t: "[]", env={}).url, "http://h:7/f")

    def test_sink_paths(self):
        self.assertEqual(expand_path("${OUT:-C:/out}/e.jsonl", {}), "C:/out/e.jsonl")
        self.assertEqual(expand_path("${OUT:-C:/out}/e.jsonl", {"OUT": "/srv"}), "/srv/e.jsonl")
        self.assertEqual(expand_path("${A:-}b", {}), "b")
        with self.assertRaises(SinkError):
            expand_path("${NOPE}/x", {})
        self.assertEqual(JsonlSink("${OUT:-a:b}/e.jsonl", env={}).path, "a:b/e.jsonl")


if __name__ == "__main__":
    unittest.main()
