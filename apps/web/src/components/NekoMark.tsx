import type { SVGProps } from "react";

/** The app icon's cat cropped to its head, with the eyes cut out so it takes the text colour. */
const NEKO_MARK_PATH =
  "M371.4 383.3 L568.7 574.5 L755.7 574.5 L953.8 383.3 L955.7 995 L367 995 Z M497.9 712.8 L568.2 712.8 L567.8 806.4 L497.4 806.4 Z M755.6 712.8 L825.9 712.8 L826 806.4 L755.6 806.4 Z";

export function NekoMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="355 383 612 612" xmlns="http://www.w3.org/2000/svg">
      <path d={NEKO_MARK_PATH} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
