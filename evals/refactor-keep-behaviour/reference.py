def build_report(orders, tax_rate=0.2):
    """A sales report: one line per customer with their total, largest first."""
    totals = {}
    for order in orders:
        if order.get("status") == "cancelled":
            continue
        customer = order["customer"].strip().title()
        amount = 0
        for item in order["items"]:
            amount += item["price"] * item.get("quantity", 1)
        if order.get("discount"):
            amount = amount * (1 - order["discount"])
        if customer in totals:
            totals[customer] = totals[customer] + amount
        else:
            totals[customer] = amount
    lines = []
    grand = 0
    names = sorted(totals, key=lambda name: (-totals[name], name))
    for name in names:
        net = totals[name]
        tax = round(net * tax_rate, 2)
        gross = round(net + tax, 2)
        grand += gross
        lines.append(f"{name}: {gross:.2f} (tax {tax:.2f})")
    if not lines:
        return "No sales."
    lines.append(f"Total: {grand:.2f}")
    return "\n".join(lines)
