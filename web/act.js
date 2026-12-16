// A form that creates something (a hotspot): sent once, however often its button is pressed while that runs.
export function onSubmit(form, action) {
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const button = form.querySelector("button:not([type])");
    if (!button.disabled) attempt(button, action);
  });
}

// A button or menu that changes something on the server. A request that fails (offline, server error) must say
// so next to the control: silence after "Stop sharing now" reads as "stopped".
export async function attempt(control, action) {
  // The whole row, so the message goes under it and not in among its buttons.
  let at = control.closest(".row, .field") ?? control;
  while (at.parentElement?.classList.contains("row")) at = at.parentElement;
  if (at.nextElementSibling?.dataset.failed !== undefined) at.nextElementSibling.remove();
  control.disabled = true;
  try {
    await action();
    return true;
  } catch (e) {
    const note = control.ownerDocument.createElement("p");
    note.className = "error";
    note.dataset.failed = "";
    note.setAttribute("role", "alert");
    note.textContent = e.message;
    at.after(note);
    return false;
  } finally {
    control.disabled = false;
  }
}
