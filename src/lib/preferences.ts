import { createSignal } from "solid-js";

export type FlipDirection = "term-first" | "paraphrase-first";

const FLIP_DIRECTION_KEY = "voka-flip-direction";

function readStoredFlipDirection(): FlipDirection {
  if (typeof window === "undefined") return "term-first";
  try {
    const raw = window.localStorage.getItem(FLIP_DIRECTION_KEY);
    return raw === "paraphrase-first" ? "paraphrase-first" : "term-first";
  } catch {
    return "term-first";
  }
}

const [flipDirectionSignal, setFlipDirectionSignal] = createSignal<FlipDirection>(
  readStoredFlipDirection(),
);

export function flipDirection(): FlipDirection {
  return flipDirectionSignal();
}

export function setFlipDirection(next: FlipDirection): void {
  setFlipDirectionSignal(next);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(FLIP_DIRECTION_KEY, next);
    } catch {
      // Ignore storage quota or private mode restrictions.
    }
  }
}

export function toggleFlipDirection(): void {
  setFlipDirection(flipDirectionSignal() === "term-first" ? "paraphrase-first" : "term-first");
}
