import type { ComponentProps } from "react";
import { toneVars, type SurfaceName } from "../tone/palette";

interface SurfaceProps extends ComponentProps<"div"> {
  name: SurfaceName;
}

export function Surface({ name, style, ...props }: SurfaceProps) {
  return <div {...props} data-surface={name} style={{ ...toneVars(name), ...style }} />;
}
