from decimal import ROUND_HALF_UP, Decimal


def price_label(price):
    """The text shown next to an item: the price with two decimals, halves rounded up."""
    return f"${Decimal(str(price)).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)}"
