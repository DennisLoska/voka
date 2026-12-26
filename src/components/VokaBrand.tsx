import { createUniqueId, type JSX } from "solid-js";
import { cn } from "@pelen/kit/ui";

export interface VokaLogoProps {
  size?: number;
  class?: string;
}

/** Crisp geometric Voka mark: two V-fanned flashcards crowned by a recall spark star. */
export function VokaLogo(props: VokaLogoProps): JSX.Element {
  const size = () => props.size ?? 28;
  const uid = createUniqueId();
  const bgId = `voka-bg-${uid}`;
  const leftId = `voka-left-${uid}`;
  const rightId = `voka-right-${uid}`;
  const sparkId = `voka-spark-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size()}
      height={size()}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      class={cn("shrink-0", props.class)}
    >
      <defs>
        <linearGradient id={bgId} x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#0B1024" />
          <stop offset="55%" stop-color="#131738" />
          <stop offset="100%" stop-color="#1B1642" />
        </linearGradient>
        <linearGradient
          id={leftId}
          x1="12"
          y1="18"
          x2="34"
          y2="52"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stop-color="#38BDF8" stop-opacity="0.72" />
          <stop offset="100%" stop-color="#0284C7" stop-opacity="0.52" />
        </linearGradient>
        <linearGradient
          id={rightId}
          x1="30"
          y1="16"
          x2="52"
          y2="52"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stop-color="#6366F1" />
          <stop offset="100%" stop-color="#38BDF8" />
        </linearGradient>
        <linearGradient
          id={sparkId}
          x1="32"
          y1="9"
          x2="32"
          y2="23"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stop-color="#FFFFFF" />
          <stop offset="100%" stop-color="#BAE6FD" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15" fill={`url(#${bgId})`} />
      <rect
        x="0.75"
        y="0.75"
        width="62.5"
        height="62.5"
        rx="14.25"
        stroke="#94A3B8"
        stroke-opacity="0.22"
        stroke-width="1.5"
      />
      <rect
        x="14"
        y="19"
        width="19"
        height="33"
        rx="4.5"
        transform="rotate(-24 23.5 35.5)"
        fill={`url(#${leftId})`}
        stroke="#7DD3FC"
        stroke-opacity="0.72"
        stroke-width="1.35"
      />
      <rect
        x="31"
        y="19"
        width="19"
        height="33"
        rx="4.5"
        transform="rotate(24 40.5 35.5)"
        fill={`url(#${rightId})`}
        fill-opacity="0.92"
        stroke="#C7D2FE"
        stroke-opacity="0.78"
        stroke-width="1.35"
      />
      <path
        d="M32 9.5L33.9 14.6L39 16.5L33.9 18.4L32 23.5L30.1 18.4L25 16.5L30.1 14.6L32 9.5Z"
        fill={`url(#${sparkId})`}
      />
    </svg>
  );
}
