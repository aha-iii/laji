/**
 * 设置页读到的「daemon 生效配置」条目（`GetConfig` 的视图层形态）。
 *
 * 与 `DesktopSettings` 的区别：那个是应用侧偏好（建 Run 时随请求传参），
 * 这个直接来自 daemon 读的那份 `config.toml` —— 显示的就是 daemon 真正会用的值。
 */
export interface ConfigEntryView {
  /** 点分键，如 `runtime.approval_timeout_secs`。 */
  key: string;
  /** 当前生效值（统一字符串化；bool → `"true"`/`"false"`）。 */
  value: string;
  /** `u32` | `bool` | `string`，供设置页选控件。 */
  kind: string;
  /** 稳定单位码（`sec` 等）；空 = 无单位。 */
  unit: string;
  /** 允许范围（字符串化）；空 = 无约束。 */
  min: string;
  max: string;
  /** 只读键：读得到、写不了。 */
  readonly: boolean;
}
