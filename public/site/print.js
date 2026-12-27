// The Print button on the QR code page. Hidden until this runs, because without it the button would do nothing.
const button = document.getElementById("print");
if (button) {
  button.hidden = false;
  button.addEventListener("click", () => window.print());
}
