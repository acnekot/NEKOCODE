import type { ColorValue } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);
const ThemedRect = withUniwind(Rect);

const HEAD =
  "M262 452 L240 228 L408 330 Q512 300 616 330 L784 228 L762 452 Q800 530 788 600 Q760 800 512 806 Q264 800 236 600 Q224 530 262 452 Z";

export function NekoMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const stroke = {
    color: props.color,
    colorClassName: props.colorClassName,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 56,
    strokeLinecap: "round",
    strokeLinejoin: "round",
  } as const;
  return (
    <Svg
      accessibilityLabel="nekocode"
      height={props.height}
      width={props.height}
      viewBox="190 190 644 644"
    >
      <ThemedPath d={HEAD} {...stroke} />
      <ThemedPath d="M352 500 L436 548 L352 596" {...stroke} />
      <ThemedRect
        x={560}
        y={570}
        width={120}
        height={52}
        rx={26}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
