/**
 * 剪贴板里的图片在 Chromium 下一律叫 `image.png`（有些来源是 `blob`），
 * 把它当成真名去落盘，去重逻辑只会堆出 `image-2.png`、`image-102.png`：
 * 名字里没有时间、没有来源，事后完全认不出是哪张截图。
 *
 * 这类占位名一律当成「没名字」，交给 `defaultPasteName` 生成带时间戳的名字。
 */
const GENERIC_NAME =
  /^(image|blob|clipboard|pasted[-_ ]?image)(\s*\d+)?(\.(png|jpe?g|gif|webp|bmp|avif|tiff?))?$/i;

/** 是否是「没有信息量」的占位文件名。 */
export function isGenericPasteName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed === "" || GENERIC_NAME.test(trimmed);
}
