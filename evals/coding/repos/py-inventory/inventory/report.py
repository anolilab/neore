def render(stock):
    lines = []
    for item in sorted(stock.items(), key=lambda item: item.name):
        lines.append(f"{item.sku:<8}{item.name:<20}{item.quantity:>5}")
    return "\n".join(lines)
