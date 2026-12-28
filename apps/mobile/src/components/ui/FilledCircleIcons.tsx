import type { Icon, IconProps } from "@tabler/icons-react-native/types";
import { forwardRef } from "react";
import Svg, { Circle, Path } from "react-native-svg";

// Tabler fills its own such icons with `currentColor`, which nothing sets, so they come out black.
const filledCircle = (filled: string): Icon =>
  forwardRef<Svg, IconProps>(({ color, size = 24, strokeWidth = 2, ...rest }, ref) => (
    <Svg ref={ref} width={size} height={size} viewBox="0 0 24 24" fill="none" {...rest}>
      <Path d={filled} fill={color} />
      <Circle cx={12} cy={12} r={9} stroke={color} strokeWidth={strokeWidth} />
    </Svg>
  ));

export const IconCircleHalfFilled = filledCircle("M12 3a9 9 0 0 1 0 18z");
export const IconCircleMostlyFilled = filledCircle("M12 12V3a9 9 0 1 1-9 9z");
