import unittest

from ingest.errors import ValidationError
from ingest.records import Record, from_dict
from ingest.validate import validate


def sample(**changes):
    data = {"id": "e1", "at": "2026-03-04T05:06:07Z", "kind": "click", "amount": 2.5}
    data.update(changes)
    return data


class RecordTests(unittest.TestCase):
    def test_unknown_fields_become_attributes(self):
        record = from_dict(sample(user="ada", attrs={"plan": "pro"}))
        self.assertEqual(record.attrs, {"plan": "pro", "user": "ada"})
        self.assertEqual(record.to_dict()["attrs"], {"plan": "pro", "user": "ada"})

    def test_required_fields(self):
        for name in ("id", "at", "kind"):
            data = sample()
            del data[name]
            with self.assertRaises(ValidationError) as caught:
                from_dict(data)
            self.assertEqual(caught.exception.field, name)

    def test_amount_must_be_a_number(self):
        with self.assertRaises(ValidationError):
            from_dict(sample(amount="lots"))
        self.assertEqual(from_dict(sample(amount="4.5")).amount, 4.5)
        self.assertEqual(from_dict(sample(amount=None)).amount, 0.0)

    def test_with_attrs_does_not_change_the_original(self):
        record = Record("a", "t", "k", 1.0, {"x": 1})
        changed = record.with_attrs(y=2)
        self.assertEqual(record.attrs, {"x": 1})
        self.assertEqual(changed.attrs, {"x": 1, "y": 2})


class ValidateTests(unittest.TestCase):
    def test_a_good_record_passes_and_is_returned(self):
        record = from_dict(sample())
        self.assertIs(validate(record), record)

    def test_each_rule(self):
        cases = [
            (sample(at="yesterday"), {}, "at"),
            (sample(amount=5_000_000), {}, "amount"),
            (sample(), {"kinds": ["view"]}, "kind"),
            (sample(), {"required": ["user"]}, "user"),
        ]
        for data, options, field in cases:
            with self.assertRaises(ValidationError) as caught:
                validate(from_dict(data), **options)
            self.assertEqual(caught.exception.field, field)


if __name__ == "__main__":
    unittest.main()
