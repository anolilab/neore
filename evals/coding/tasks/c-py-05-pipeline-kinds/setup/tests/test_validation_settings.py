import unittest

from ingest.config import load
from ingest.pipeline import build


def item(id, kind="click", **extra):
    data = {"id": id, "at": "2026-01-01T00:00:00Z", "kind": kind, "amount": 1}
    data.update(extra)
    return data


class ValidationSettingsTests(unittest.TestCase):
    def test_defaults_allow_everything(self):
        config = load("")
        self.assertEqual(config.get("pipeline", "kinds"), [])
        self.assertEqual(config.get("pipeline", "required"), [])

    def test_the_environment_wins(self):
        config = load("[pipeline]\nkinds = click\n", {"INGEST_PIPELINE_KINDS": "view, purchase"})
        self.assertEqual(config.get("pipeline", "kinds"), ["view", "purchase"])

    def test_a_pipeline_built_from_settings_refuses_other_kinds(self):
        config = load("[pipeline]\nkinds = click, view\nrequired = user\n")
        pipeline = build(config, records=[item("a", user="u1"), item("b", kind="purchase", user="u1"), item("c")])
        counters = pipeline.run()
        self.assertEqual((counters["read"], counters["written"], counters["invalid"]), (3, 1, 2))
        self.assertEqual([id for id, _ in pipeline.errors], ["b", "c"])


if __name__ == "__main__":
    unittest.main()
