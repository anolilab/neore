def render(stock):
    lines = []
    grouped = stock.by_category()
    for category in sorted(grouped):
        lines.append(f"[{category}]")
        for item in sorted(grouped[category], key=lambda item: item.name):
            lines.append(f"{item.sku:<8}{item.name:<20}{item.quantity:>5}")
    return "\n".join(lines)
