import type { JSX } from "solid-js";
import { cn } from "@pelen/kit/ui";

export interface VokaLogoProps {
  size?: number;
  class?: string;
}

/** Crisp geometric Voka mark: layered flashcards + spark star, themed via semantic tokens. */
export function VokaLogo(props: VokaLogoProps): JSX.Element {
  const size = () => props.size ?? 26;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size()}
      height={size()}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      class={cn("shrink-0", props.class)}
    >
      <rect width="32" height="32" rx="8" class="fill-primary/15 stroke-primary/40" stroke-width="1" />
      <rect
        x="7"
        y="7.5"
        width="15"
        height="18"
        rx="3"
        transform="rotate(-8 14.5 16.5)"
        class="fill-primary/25 stroke-primary/60"
        stroke-width="1.2"
      />
      <rect
        x="10"
        y="7"
        width="15"
        height="18"
        rx="3"
        class="fill-primary stroke-primary-foreground/30"
        stroke-width="0.75"
      />
      <path
        d="M17.5 11.2 18.7 14.5 22 15.7 18.7 16.9 17.5 20.2 16.3 16.9 13 15.7 16.3 14.5 17.5 11.2Z"
        class="fill-primary-foreground"
      />
    </svg>
  );
}
