// Ensure a running lajid has loaded the same model profiles as config.toml / Desktop settings.

import type { DaemonClient } from "@laji/client-core/daemon/client";

import { applyDaemonConfigReload } from "./daemon-config-reload";
import type { DesktopDaemon } from "./daemon";
import type { Logger } from "@laji/client-core/daemon/lifecycle";
import type { UserModelEntry } from "../shared/user-models";

export function expectedDaemonProfileNames(models: readonly UserModelEntry[]): Set<string> {
  const names = new Set<string>();
  for (const m of models) {
    if (m.enabled) names.add(m.id);
  }
  return names;
}

export async function daemonHasExpectedProfiles(
  daemon: DesktopDaemon,
  expected: Set<string>,
): Promise<boolean> {
  if (!(await daemon.probe())) return true;
  let client: DaemonClient;
  try {
    client = await daemon.ensureClient();
  } catch {
    return false;
  }
  const catalog = await client.listModelProfiles();
  if (!catalog) return false;
  const live = new Set(catalog.profiles.map((p) => p.name));
  for (const name of expected) {
    if (!live.has(name)) return false;
  }
  return true;
}

/** Hot-reload lajid when config.toml profiles changed or an old daemon is missing Desktop-managed profiles. */
export async function ensureDaemonProfilesFresh(
  daemon: DesktopDaemon,
  models: readonly UserModelEntry[],
  modelConfigChanged: boolean,
  log: Logger,
): Promise<void> {
  const expected = expectedDaemonProfileNames(models);
  if (modelConfigChanged) {
    await applyDaemonConfigReload(daemon, log, "model profile sync");
    return;
  }
  if (!(await daemon.probe())) {
    log.info(`daemon not reachable at ${daemon.connection.socketPath}`);
    return;
  }
  if (await daemonHasExpectedProfiles(daemon, expected)) {
    await daemon.ensureClient();
    log.info(`daemon connected at ${daemon.connection.socketPath}`);
    return;
  }
  await applyDaemonConfigReload(daemon, log, "missing model profiles");
}
