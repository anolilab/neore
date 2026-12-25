def price_label(price):
    """The text shown next to an item: the price with two decimals."""
    return f"${int(price * 100) / 100:.2f}"
