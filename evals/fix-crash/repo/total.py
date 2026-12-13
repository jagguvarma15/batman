"""Print the total of the amount column of a CSV file."""
import csv
import sys


def total_of(path):
    total = 0
    with open(path, newline="") as file:
        for row in csv.DictReader(file):
            total += row["amount"]
    return total


if __name__ == "__main__":
    print(f"Total: {total_of(sys.argv[1]):.2f}")
