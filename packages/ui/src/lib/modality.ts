/**
 * Was the last input from the keyboard? Tooltips use it to show on keyboard focus only (the same
 * idea as :focus-visible, which isn't available in every environment the components run in).
 */
let keyboard = false;
let installed = false;

function install() {
  if (installed || typeof document === "undefined") return;
  installed = true;
  const onKey = (e: KeyboardEvent) => {
    if (!e.metaKey && !e.ctrlKey && !e.altKey) keyboard = true;
    else if (e.key === "Tab") keyboard = true;
  };
  const onPointer = () => {
    keyboard = false;
  };
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("pointerdown", onPointer, true);
  document.addEventListener("mousedown", onPointer, true);
}

export function lastInputWasKeyboard(): boolean {
  install();
  return keyboard;
}

install();
