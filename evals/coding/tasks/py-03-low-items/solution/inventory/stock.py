from .item import Item


class Stock:
    def __init__(self):
        self._items = {}

    def add(self, item):
        existing = self._items.get(item.sku)
        if existing:
            existing.quantity += item.quantity
        else:
            self._items[item.sku] = item
        return self._items[item.sku]

    def remove(self, sku, quantity):
        item = self._items[sku]
        item.quantity -= quantity
        return item

    def get(self, sku):
        return self._items.get(sku)

    def items(self):
        return list(self._items.values())

    def low_items(self, threshold):
        low = [item for item in self._items.values() if item.quantity < threshold]
        return sorted(low, key=lambda item: (item.quantity, item.sku))

    def total_value(self):
        return sum(item.price * item.quantity for item in self._items.values())
