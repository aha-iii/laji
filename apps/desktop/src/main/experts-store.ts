// Installed expert personas from plugin packs + active selection for agentd.

import * as fs from "node:fs";
import * as path from "node:path";

import type { ExpertCard, ExpertListView } from "../shared/desktop-messages";
import { parseExpert } from "../shared/expert-format";
import { expertsRegistryPath, globalContextLayersDir, globalExpertsDir } from "./laji-paths";

export type { ExpertCard, ExpertListView };

interface ExpertsRegistryDoc {
  activeId: string | null;
}

export class ExpertsStore {
  list(): ExpertListView {
    const dir = globalExpertsDir();
    const reg = this.readRegistry();
    const experts: ExpertCard[] = [];
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).sort()) {
        if (!name.endsWith(".md")) continue;
        const filePath = path.join(dir, name);
        try {
          const parsed = parseExpert(fs.readFileSync(filePath, "utf8"));
          const pluginPrefix = name.includes("--") ? (name.split("--")[0] ?? "") : "";
          experts.push({
            id: parsed.front.id,
            name: parsed.front.name,
            description: parsed.front.description,
            fileName: name,
            pluginPrefix,
            active: reg.activeId === parsed.front.id,
          });
        } catch {
          /* skip invalid pack file */
        }
      }
    }
    return {
      expertsDir: dir,
      registryPath: expertsRegistryPath(),
      activeId: reg.activeId,
      experts,
    };
  }

  setActive(id: string | null): ExpertListView {
    const view = this.list();
    if (id !== null && !view.experts.some((e) => e.id === id)) {
      throw new Error(`expert not installed: ${id}`);
    }
    this.writeRegistry({ activeId: id });
    return this.list();
  }

  clearActiveIfMissing(): void {
    const view = this.list();
    if (view.activeId !== null && !view.experts.some((e) => e.id === view.activeId)) {
      this.writeRegistry({ activeId: null });
    }
  }

  private readRegistry(): ExpertsRegistryDoc {
    try {
      return JSON.parse(fs.readFileSync(expertsRegistryPath(), "utf8")) as ExpertsRegistryDoc;
    } catch {
      return { activeId: null };
    }
  }

  private writeRegistry(doc: ExpertsRegistryDoc): void {
    fs.mkdirSync(path.dirname(expertsRegistryPath()), { recursive: true });
    fs.writeFileSync(expertsRegistryPath(), `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  }
}

export function removeExpertFiles(fileNames: string[]): void {
  for (const name of fileNames) {
    const dest = path.join(globalExpertsDir(), name);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
  }
}

export function removeContextLayerFiles(fileNames: string[]): void {
  for (const name of fileNames) {
    const dest = path.join(globalContextLayersDir(), name);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
  }
}
