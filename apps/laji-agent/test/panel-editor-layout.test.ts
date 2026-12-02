import { describe, expect, it } from "vitest";

import {
  DRAWER_MIN_HEIGHT_PX,
  capDrawerHeightPx,
  capPanelWidthPx,
  defaultEditorPanelWidthPx,
  maximizedDrawerHeightPx,
  panelShowsEditorDoc,
} from "../src/renderer/panel-editor-layout";
import type { OpenDoc } from "../src/renderer/state/desktop";

describe("panelShowsEditorDoc", () => {
  const fileDoc: OpenDoc = { id: "1", kind: "file", path: "src/a.ts" };
  const diffDoc: OpenDoc = {
    id: "2",
    kind: "diff",
    title: "a.ts",
    path: "src/a.ts",
    original: "",
    modified: "x",
  };

  it("includes files tab file/plan and changes tab diff/review", () => {
    expect(panelShowsEditorDoc(fileDoc, "files")).toBe(true);
    expect(panelShowsEditorDoc(diffDoc, "changes")).toBe(true);
  });

  it("excludes mismatched tab and doc kind", () => {
    expect(panelShowsEditorDoc(diffDoc, "files")).toBe(false);
    expect(panelShowsEditorDoc(fileDoc, "changes")).toBe(false);
    expect(panelShowsEditorDoc(null, "files")).toBe(false);
  });
});

describe("defaultEditorPanelWidthPx", () => {
  it("uses 50% of viewport (1:1 with the left work area), capped at 960px", () => {
    expect(defaultEditorPanelWidthPx(1280)).toBe(640);
    expect(defaultEditorPanelWidthPx(2400)).toBe(960);
    expect(defaultEditorPanelWidthPx(800)).toBe(400);
  });
});

describe("capPanelWidthPx", () => {
  it("measures the chat floor against the body, not the whole window", () => {
    // 1900px window − 360px sidebar = 1540px body → panel caps at 1540 − 200.
    expect(capPanelWidthPx(1400, 1540, 300)).toBe(1340);
    expect(capPanelWidthPx(600, 1540, 300)).toBe(600);
  });

  it("caps the panel so the chat keeps its floor when the body can afford it", () => {
    // 700px body − 200px chat floor → panel stops at 500.
    expect(capPanelWidthPx(900, 700, 300)).toBe(500);
  });
});

describe("capDrawerHeightPx", () => {
  it("leaves a conversation strip on top: 90% of the column", () => {
    // 900px column → the drawer may grow to 810, never 900.
    expect(capDrawerHeightPx(1200, 900)).toBe(810);
    expect(capDrawerHeightPx(400, 900)).toBe(400);
  });

  it("refuses heights below the usable minimum", () => {
    expect(capDrawerHeightPx(40, 900)).toBe(DRAWER_MIN_HEIGHT_PX);
    expect(capDrawerHeightPx(-120, 900)).toBe(DRAWER_MIN_HEIGHT_PX);
  });

  it("keeps a usable minimum even in a very short window", () => {
    // 100px column × 0.9 = 90 < 128 → the floor wins so the drawer is not a sliver.
    expect(capDrawerHeightPx(300, 100)).toBe(DRAWER_MIN_HEIGHT_PX);
  });
});

describe("maximizedDrawerHeightPx", () => {
  it("is the clamped maximum for the container", () => {
    expect(maximizedDrawerHeightPx(900)).toBe(810);
  });
});
