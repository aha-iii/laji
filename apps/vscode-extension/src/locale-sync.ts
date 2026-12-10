// 设置页改了界面语言 → 已挂载的聊天面板即时换文案。
//
// 语言存在扩展自己的设置里（`globalState`），聊天面板是另一个 webview 实例，两者之间原本没有
// 通路，所以面板只认挂载那一刻的 `<html lang>`。这条事件把「改了语言」这一件事直接送到面板。

import * as vscode from "vscode";

const emitter = new vscode.EventEmitter<string>();

export function publishLocale(locale: string): void {
  emitter.fire(locale);
}

export const onLocalePublish: vscode.Event<string> = emitter.event;
