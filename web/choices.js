// The Privacy page's switches. Every purpose sent to PUT /api/me/consent is recorded as that person's own
// choice, which then outlasts the defaults of wherever they live, so only the switch they flipped is sent.
export function bindChoices(form, save) {
  form.addEventListener("change", async ({ target: box }) => {
    // A refused or unsent change is undone, so the switch never shows a choice that isn't saved.
    if (!(await save({ [box.name]: box.checked }))) box.checked = !box.checked;
  });
}
