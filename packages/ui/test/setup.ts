import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => {
  cleanup();
  // The shared overlay layer lives on <body>; start every test with an empty one.
  for (const el of document.querySelectorAll("[data-dv-layer]")) el.innerHTML = "";
});
