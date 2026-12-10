// The React webview imports the view model through `src/shared/*`, which only
// re-exports `@laji/client-core`. These files carry no logic, so the test pins
// the re-exported surface: a rename or a dropped export in the shared package
// fails here instead of inside a bundle (or, worse, at runtime in the webview).
//
// The behaviour of the modules themselves is covered in
// `packages/laji-client-core/test`.

import { describe, expect, it } from "vitest";

import * as coreArgs from "@laji/client-core/shared/args";
import * as coreDiff from "@laji/client-core/shared/diff";
import * as coreEvents from "@laji/client-core/shared/events";
import * as coreIndexView from "@laji/client-core/shared/indexView";
import * as coreMessages from "@laji/client-core/shared/messages";
import * as coreModel from "@laji/client-core/shared/model";
import * as coreModels from "@laji/client-core/shared/models";
import * as corePrompt from "@laji/client-core/shared/prompt";
import * as coreReducer from "@laji/client-core/shared/reducer";
import * as coreSummary from "@laji/client-core/shared/summary";

import * as args from "../src/shared/args";
import * as diff from "../src/shared/diff";
import * as events from "../src/shared/events";
import * as indexView from "../src/shared/indexView";
import * as messages from "../src/shared/messages";
import * as model from "../src/shared/model";
import * as models from "../src/shared/models";
import * as prompt from "../src/shared/prompt";
import * as reducer from "../src/shared/reducer";
import * as summary from "../src/shared/summary";

const MODULES: ReadonlyArray<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ["args", args, coreArgs],
  ["diff", diff, coreDiff],
  ["events", events, coreEvents],
  ["indexView", indexView, coreIndexView],
  ["messages", messages, coreMessages],
  ["model", model, coreModel],
  ["models", models, coreModels],
  ["prompt", prompt, corePrompt],
  ["reducer", reducer, coreReducer],
  ["summary", summary, coreSummary],
];

describe("src/shared re-exports", () => {
  it.each(MODULES)("%s exposes exactly the shared package's runtime exports", (_name, local, core) => {
    expect(Object.keys(local).sort()).toEqual(Object.keys(core).sort());
    for (const key of Object.keys(core)) {
      expect(local[key]).toBe(core[key]);
    }
  });

  it("keeps the entry points the webview and the extension host rely on", () => {
    expect(typeof messages.decodeWebviewMessage).toBe("function");
    expect(typeof messages.decodeHostMessage).toBe("function");
    expect(typeof events.normalizeRunEvent).toBe("function");
    expect(typeof reducer.reduceConversation).toBe("function");
    expect(model.EMPTY_CONVERSATION).toEqual({ runs: [] });
  });
});
