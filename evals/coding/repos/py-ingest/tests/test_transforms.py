import unittest

from ingest import transforms
from ingest.records import Record


def rec(id, kind="Click", attrs=None, amount=1.0):
    return Record(id, "2026-01-01T00:00:00Z", kind, amount, attrs or {})


class TransformTests(unittest.TestCase):
    def test_normalize_kind(self):
        self.assertEqual([r.kind for r in transforms.normalize_kind([rec("a", " Click "), rec("b", "VIEW")])], ["click", "view"])

    def test_drop_nulls(self):
        out = list(transforms.drop_nulls([rec("a", attrs={"x": None, "y": "", "z": 0})]))
        self.assertEqual(out[0].attrs, {"z": 0})

    def test_keep_fields(self):
        records = [rec("a", attrs={"x": 1, "y": 2})]
        self.assertEqual(list(transforms.keep_fields(records, ["y"]))[0].attrs, {"y": 2})
        self.assertEqual(list(transforms.keep_fields(records, []))[0].attrs, {"x": 1, "y": 2})

    def test_rename_attr(self):
        out = list(transforms.rename_attr([rec("a", attrs={"old": 1}), rec("b")], "old", "new"))
        self.assertEqual(out[0].attrs, {"new": 1})
        self.assertEqual(out[1].attrs, {})

    def test_dedupe_keeps_the_first(self):
        records = [rec("a", attrs={"user": "u1"}), rec("b", attrs={"user": "u1"}), rec("c", attrs={"user": "u2"}), rec("d")]
        self.assertEqual([r.id for r in transforms.dedupe(records, "user")], ["a", "c", "d"])
        self.assertEqual([r.id for r in transforms.dedupe([rec("a"), rec("a"), rec("b")], "id")], ["a", "b"])

    def test_enrich(self):
        out = list(transforms.enrich([rec("a", attrs={"code": "us"}), rec("b", attrs={"code": "xx"})], {"us": "United States"}, "country", "code"))
        self.assertEqual(out[0].attrs["country"], "United States")
        self.assertNotIn("country", out[1].attrs)

    def test_batched(self):
        sizes = [len(batch) for batch in transforms.batched((rec(str(i)) for i in range(7)), 3)]
        self.assertEqual(sizes, [3, 3, 1])
        self.assertEqual(list(transforms.batched([], 3)), [])


if __name__ == "__main__":
    unittest.main()
