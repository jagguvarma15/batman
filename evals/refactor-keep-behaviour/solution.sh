#!/bin/sh
# One way to do the task. Run in the repository. It proves the task can be done and the check can tell.
set -eu
cat > report.py <<'EOF'
def order_amount(order):
    """What one order comes to, after its discount."""
    amount = sum(item["price"] * item.get("quantity", 1) for item in order["items"])
    if order.get("discount"):
        amount = amount * (1 - order["discount"])
    return amount


def totals_by_customer(orders):
    """Each customer's total over the orders that were not cancelled."""
    totals = {}
    for order in orders:
        if order.get("status") == "cancelled":
            continue
        customer = order["customer"].strip().title()
        totals[customer] = totals.get(customer, 0) + order_amount(order)
    return totals


def customer_line(name, net, tax_rate):
    """One report line, and the gross amount it shows."""
    tax = round(net * tax_rate, 2)
    gross = round(net + tax, 2)
    return f"{name}: {gross:.2f} (tax {tax:.2f})", gross


def build_report(orders, tax_rate=0.2):
    """A sales report: one line per customer with their total, largest first."""
    totals = totals_by_customer(orders)
    if not totals:
        return "No sales."
    lines = []
    grand = 0
    for name in sorted(totals, key=lambda name: (-totals[name], name)):
        line, gross = customer_line(name, totals[name], tax_rate)
        lines.append(line)
        grand += gross
    lines.append(f"Total: {grand:.2f}")
    return "\n".join(lines)
EOF
