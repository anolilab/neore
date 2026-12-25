def to_csv(stock):
    rows = ["sku,name,quantity"]
    for item in stock.items():
        rows.append(f"{item.sku},{item.name},{item.quantity}")
    return "\n".join(rows)
