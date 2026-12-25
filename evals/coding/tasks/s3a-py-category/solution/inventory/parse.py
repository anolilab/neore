from .item import Item


def parse_line(line):
    """'SKU1,Widget,9.5,3[,category]' -> Item."""
    parts = line.split(",")
    sku, name, price, quantity = parts[:4]
    category = parts[4].strip() if len(parts) > 4 else "general"
    return Item(sku.strip(), name.strip(), float(price), int(quantity), category)
