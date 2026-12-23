import unittest

from inventory.item import Item
from inventory.stock import Stock


class BasicTest(unittest.TestCase):
    def test_add_merges_quantities(self):
        stock = Stock()
        stock.add(Item("A1", "Anvil", 9.0, 1))
        stock.add(Item("A1", "Anvil", 9.0, 2))
        self.assertEqual(stock.get("A1").quantity, 3)


if __name__ == "__main__":
    unittest.main()
