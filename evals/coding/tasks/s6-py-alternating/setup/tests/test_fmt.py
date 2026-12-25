import unittest

from inventory.fmt import pad, short


class FmtTest(unittest.TestCase):
    def test_short_clips(self):
        self.assertEqual(short("abcdefghij", 6), "abcde…")

    def test_short_never_pads(self):
        self.assertEqual(short("abc", 6), "abc")

    def test_pad_pads(self):
        self.assertEqual(pad("abc", 6), "abc   ")

    def test_pad_never_clips(self):
        self.assertEqual(pad("abcdefghij", 6), "abcdefghij")


if __name__ == "__main__":
    unittest.main()
