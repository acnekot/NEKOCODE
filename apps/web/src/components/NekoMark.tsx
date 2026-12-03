import type { SVGProps } from "react";

export function NekoMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="190 190 644 644" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g stroke="currentColor" strokeWidth="56" strokeLinecap="round" strokeLinejoin="round">
        <path d="M262 452 L240 228 L408 330 Q512 300 616 330 L784 228 L762 452 Q800 530 788 600 Q760 800 512 806 Q264 800 236 600 Q224 530 262 452 Z" />
        <path d="M352 500 L436 548 L352 596" />
      </g>
      <rect x="560" y="570" width="120" height="52" rx="26" fill="currentColor" />
    </svg>
  );
}
