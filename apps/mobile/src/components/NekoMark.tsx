import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

// Same shape as apps/web/src/components/NekoMark.tsx: the app icon's cat with the eyes cut out.
const MARK =
  "M371.4 383.3 L568.7 574.5 L755.7 574.5 L953.8 383.3 L955.7 995 L367 995 Z M497.9 712.8 L568.2 712.8 L567.8 806.4 L497.4 806.4 Z M755.6 712.8 L825.9 712.8 L826 806.4 L755.6 806.4 Z";

export function NekoMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="nekocode"
      height={props.height}
      width={props.height}
      viewBox="355 383 612 612"
    >
      <ThemedPath
        d={MARK}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
        fillRule="evenodd"
      />
    </Svg>
  );
}
