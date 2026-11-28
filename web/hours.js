/**
 * Sharing hours as ranges: [8, 9, 10, 18, 19] -> [["08:00", "11:00"], ["18:00", "20:00"]].
 * An hour h means sharing from h:00 to h+1:00. A range across midnight is joined ([22, 23, 0, 1] ->
 * 22:00-02:00). An empty list or all 24 hours means any time and gives [].
 */
export function hourRanges(hours) {
  const on = new Set(hours.filter((h) => Number.isInteger(h) && h >= 0 && h <= 23));
  if (on.size === 0 || on.size === 24) return [];
  const pad = (h) => `${String(h % 24).padStart(2, "0")}:00`;
  // Start at an hour that is off, so a range across midnight isn't split in two.
  let start = 0;
  while (on.has(start)) start++;
  const out = [];
  for (let i = 1; i <= 24; i++) {
    const h = (start + i) % 24;
    if (on.has(h) && !on.has((h + 23) % 24)) out.push([h]);
    if (on.has(h) && !on.has((h + 1) % 24)) out.at(-1).push(h + 1);
  }
  return out.map(([a, b]) => [pad(a), pad(b)]);
}
