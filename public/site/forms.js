// The signed-in and setup pages. Every form works without this file.
{
  // A second tap while the first is on its way would send the form twice: two test calls, or "that link was already used".
  const forms = document.querySelectorAll('form[method="post"]');
  const free = (form) => delete form.dataset.sent;
  for (const form of forms) {
    form.addEventListener("submit", (e) => {
      if (form.dataset.sent) return e.preventDefault();
      form.dataset.sent = "1";
      setTimeout(free, 8000, form); // a download leaves the page open, and a lost connection may need another try
    });
  }
  addEventListener("pageshow", () => forms.forEach(free)); // back button

  // Copy buttons for the forwarding codes: nobody can read a code and dial it on the same phone. Hidden until this runs.
  if (navigator.clipboard) {
    for (const b of document.querySelectorAll("button[data-copy]")) {
      b.hidden = false;
      b.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(b.dataset.copy);
          b.textContent = "Copied";
        } catch {
          b.textContent = "Press and hold the code to copy it";
        }
      });
    }
  }
}
