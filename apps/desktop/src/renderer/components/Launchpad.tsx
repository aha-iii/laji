// Global Launchpad: a persistent floating button that expands a 2×2 grid of
// workspaces (tiles) over the shell. Tiles map to the existing desktop routes;
// adding a future workspace view only needs a new entry in `TILES`.

import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { Route } from "../state/desktop";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

interface Props {
  route: Route;
  onNavigate(route: Route): void;
}

interface Tile {
  id: string;
  route: Route;
  icon: string;
  labelKey: MessageKey;
  descKey: MessageKey;
  tint: "g1" | "g2" | "g3" | "g4";
}

const TILES: Tile[] = [
  { id: "assistant", route: "main", icon: "message", labelKey: "launchpad.item.assistant", descKey: "launchpad.item.assistant.desc", tint: "g1" },
  { id: "workshop", route: "skills", icon: "layers", labelKey: "launchpad.item.workshop", descKey: "launchpad.item.workshop.desc", tint: "g2" },
  { id: "connectors", route: "connectors", icon: "plug", labelKey: "launchpad.item.connectors", descKey: "launchpad.item.connectors.desc", tint: "g3" },
  { id: "usage", route: "usage", icon: "users", labelKey: "launchpad.item.usage", descKey: "launchpad.item.usage.desc", tint: "g4" },
];

export function Launchpad({ route, onNavigate }: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const choose = (tile: Tile) => {
    setOpen(false);
    onNavigate(tile.route);
  };

  return (
    <>
      <button type="button" className="lp-fab" aria-label={t("launchpad.aria")} onClick={() => setOpen((o) => !o)}>
        <Icon name="layers" size={20} />
      </button>

      {open && (
        <div className="nd-overlay nd-overlay-center lp-overlay" onMouseDown={() => setOpen(false)}>
          <div className="lp-panel" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={t("launchpad.title")}>
            <div className="lp-head">
              <span className="lp-title">{t("launchpad.title")}</span>
              <span className="lp-sub">{t("launchpad.subtitle")}</span>
            </div>
            <div className="lp-grid">
              {TILES.map((tile, i) => {
                const active = route === tile.route;
                return (
                  <button
                    key={tile.id}
                    type="button"
                    className={`lp-item${active ? " active" : ""}`}
                    style={{ "--lp-i": i } as React.CSSProperties}
                    onClick={() => choose(tile)}
                  >
                    <span className={`lp-icon ${tile.tint}`}>
                      <Icon name={tile.icon} size={22} />
                    </span>
                    <span className="lp-text">
                      <span className="lp-name">{t(tile.labelKey)}</span>
                      <span className="lp-desc">{t(tile.descKey)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
