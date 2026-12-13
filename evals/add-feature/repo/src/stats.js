/** The arithmetic mean of a list of numbers. */
export function mean(numbers) {
  if (numbers.length === 0) throw new RangeError('mean of an empty list');
  return numbers.reduce((sum, n) => sum + n, 0) / numbers.length;
}
