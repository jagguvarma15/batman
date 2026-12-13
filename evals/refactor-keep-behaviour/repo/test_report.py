import unittest

from report import build_report


class BuildReport(unittest.TestCase):
    def test_one_customer(self):
        orders = [{"customer": "ada", "items": [{"price": 10, "quantity": 2}]}]
        self.assertEqual(build_report(orders), "Ada: 24.00 (tax 4.00)\nTotal: 24.00")

    def test_nothing_sold(self):
        self.assertEqual(build_report([]), "No sales.")


if __name__ == "__main__":
    unittest.main()
