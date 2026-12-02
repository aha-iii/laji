// 「我装了自己做的皮肤，选中后下次启动还得是它」——这条链路横跨
// 目录扫描 → 模块级注册表 → settings 文档归一化，任何一环缺口都表现为
// 重启回默认皮肤。这里锁住端到端的顺序契约。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { syncPackSkinRegistry } from "../src/main/skin-packs";
import { setInstalledPackSkins } from "../src/shared/settings";
import { parseUserSettingsDocument, serializeUserSettingsDocument } from "../src/shared/settings-file";

let userData: string;

function makePack(id: string): void {
  const dir = path.join(userData, "skins", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "skin.json"),
    JSON.stringify({ id, name: id, accents: ["gold"], defaultAccent: "gold" }),
  );
  fs.writeFileSync(path.join(dir, "skin.css"), `/* ${id} */`);
}

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "skin-persist-"));
});

afterEach(() => {
  setInstalledPackSkins([]);
  fs.rmSync(userData, { recursive: true, force: true });
});

describe("installed skin-pack selection survives a restart", () => {
  it("keeps the selected pack id when the registry is populated first", () => {
    makePack("tianjige");
    syncPackSkinRegistry(userData);

    // 顺序契约：注册表先就绪，再解析 settings 文档。
    const doc = parseUserSettingsDocument(
      JSON.stringify({ workbenchSkin: "tianjige", workbenchSkinAccent: "gold" }),
    );

    expect(doc.settings.workbenchSkin).toBe("tianjige");
    expect(doc.settings.workbenchSkinAccent).toBe("gold");
  });

  it("round-trips a user-chosen pack through a second boot", () => {
    makePack("tianjige");
    makePack("yoyo");

    syncPackSkinRegistry(userData);
    const firstBoot = parseUserSettingsDocument(JSON.stringify({ workbenchSkin: "yoyo" }));
    expect(firstBoot.settings.workbenchSkin).toBe("yoyo");
    const saved = serializeUserSettingsDocument(firstBoot);

    // 重启 = 新的主进程：模块级注册表是空的，必须重新扫描一次。
    setInstalledPackSkins([]);
    syncPackSkinRegistry(userData);

    expect(parseUserSettingsDocument(saved).settings.workbenchSkin).toBe("yoyo");
  });

  it("still falls back to default when the registry is empty (uninstalled pack)", () => {
    makePack("tianjige");
    expect(parseUserSettingsDocument(JSON.stringify({ workbenchSkin: "tianjige" })).settings.workbenchSkin).toBe(
      "default",
    );
  });

  it("ignores broken sibling entries instead of dropping every pack", () => {
    makePack("tianjige");
    // 真实机器上见过的两种残渣：安装中断留下的 0 字节同名文件、清单写坏的半包。
    fs.writeFileSync(path.join(userData, "skins", "zhiweiguan"), "");
    fs.mkdirSync(path.join(userData, "skins", "broken"), { recursive: true });
    fs.writeFileSync(path.join(userData, "skins", "broken", "skin.json"), "{not json");

    syncPackSkinRegistry(userData);

    expect(parseUserSettingsDocument(JSON.stringify({ workbenchSkin: "tianjige" })).settings.workbenchSkin).toBe(
      "tianjige",
    );
  });
});
