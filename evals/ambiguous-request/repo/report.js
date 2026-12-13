/** One line per event: its date, then its name. */
export function report(events) {
  return events.map((event) => `${event.date.toISOString().slice(0, 10)}  ${event.name}`).join('\n');
}
