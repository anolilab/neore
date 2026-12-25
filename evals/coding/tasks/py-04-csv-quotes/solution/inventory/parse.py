import csv

from .item import Item


def parse_line(line):
    """'SKU1,Widget,9.5,3' -> Item."""
    sku, name, price, quantity = next(csv.reader([line], skipinitialspace=True))
    return Item(sku.strip(), name.strip(), float(price), int(quantity))
