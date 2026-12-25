def empty_skus(stock):
    return sorted(item.sku for item in stock.items() if item.quantity == 0)
