// 终端皮肤的撕离活动栏（V2 + 收起态 A 方案 + 磁吸）。
// 交互本体在 components/FloatRail.tsx（默认皮肤共用），这里只把终端皮肤的 store /
// 类名前缀接上 —— 视觉全部在 skins/terminal/terminal.css 的 .tty-float-rail*。
import type { ComponentProps } from "react";

import { PanelStrip } from "../PanelStrip";
import { FloatRail } from "../FloatRail";
import { ttyRailStore, useTtyRailState } from "./tty-rail-bus";

type Props = ComponentProps<typeof PanelStrip>;

export function TtyFloatRail(props: Props) {
  const rail = useTtyRailState();

  return (
    <FloatRail variant="tty" store={ttyRailStore} visible={rail.visible}>
      <PanelStrip {...props} />
    </FloatRail>
  );
}
