from .item import Item
from .report import render

USAGE = "usage: add|remove|value|report"


def main(argv, stock, out=print):
    if not argv:
        out(USAGE)
        return 2
    command, args = argv[0], argv[1:]
    if command == "add" and len(args) == 4:
        sku, name, price, quantity = args
        try:
            stock.add(Item(sku, name, float(price), int(quantity)))
        except ValueError:
            out("error: bad number")
            return 2
        out(f"added {sku}")
        return 0
    if command == "remove" and len(args) == 2:
        sku, quantity = args
        item = stock.get(sku)
        if item is None:
            out(f"error: unknown sku {sku}")
            return 2
        try:
            amount = int(quantity)
        except ValueError:
            out("error: bad number")
            return 2
        if amount > item.quantity:
            out("error: not enough stock")
            return 2
        item.quantity -= amount
        out(f"removed {amount} of {sku}")
        return 0
    if command == "value" and not args:
        out(f"total value: {stock.total_value():.2f}")
        return 0
    if command == "report" and not args:
        out(render(stock))
        return 0
    out(USAGE)
    return 2
