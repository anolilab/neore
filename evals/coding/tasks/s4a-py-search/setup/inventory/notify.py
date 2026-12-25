def low_stock_message(item, threshold):
    if item.quantity >= threshold:
        return None
    return f"{item.name} ({item.sku}): only {item.quantity} left"
