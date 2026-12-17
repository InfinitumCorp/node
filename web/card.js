// A saved hotspot, shown on its own card. The page is not redrawn: that would wipe a router key shown only once.
// `h` is what the card's other buttons read (share, remove), so it takes the saved values too.
// Returns true if the network name changed.
export function showSaved(card, h, saved) {
  const renamed = saved.ssid !== h.ssid;
  Object.assign(h, saved);
  card.querySelector("[data-name]").textContent = h.name;
  card.querySelector("[data-ssid]").textContent = h.ssid;
  // As the server stored them (spaces trimmed).
  for (const [field, value] of [["hname", h.name], ["ssid", h.ssid], ["note", h.note ?? ""]]) card.elements.namedItem(field).value = value;
  return renamed;
}
