import unittest

import eval_reference
import report

CASES = [
    [],
    [{"customer": "ada", "items": [{"price": 10, "quantity": 2}]}],
    [{"customer": " grace ", "items": [{"price": 19.99}], "discount": 0.1}, {"customer": "GRACE", "items": [{"price": 5, "quantity": 3}]}],
    [{"customer": "ada", "status": "cancelled", "items": [{"price": 100}]}],
    [
        {"customer": "linus", "items": [{"price": 7.5, "quantity": 4}, {"price": 1.25}]},
        {"customer": "ada", "items": [{"price": 31.25}]},
        {"customer": "bob", "items": [{"price": 31.25}]},
        {"customer": "eve", "status": "cancelled", "items": [{"price": 999}]},
    ],
]


class SameOutput(unittest.TestCase):
    def test_same_as_before(self):
        for orders in CASES:
            for rate in (0.2, 0.0, 0.075):
                self.assertEqual(report.build_report(orders, rate), eval_reference.build_report(orders, rate))
        self.assertEqual(report.build_report(CASES[1]), eval_reference.build_report(CASES[1]))


if __name__ == "__main__":
    unittest.main()
