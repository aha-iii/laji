// Installed expert personas from plugin packs + enabled set for agentd catalog.

import * as fs from "node:fs";
import * as path from "node:path";

import type {
  ExpertCard,
  ExpertListView,
  ExpertMarketEntry,
  ExpertMarketView,
  ExpertSaveResult,
  ExpertUploadPrecheck,
  SkillSource,
  TeamSpec,
} from "../shared/desktop-messages";
import {
  EXPERT_METADATA_FILE,
  avatarFileName,
  compileExpertMarkdown,
  customExpertFileName,
  memberAvatarFileName,
  memberAvatarPrefix,
  parseExpert,
  parseExpertMetadata,
  renderPackAppendix,
  resolveRouteCards,
  resolveTeamSpec,
  splitFrontMatter,
  teamMemberFileName,
  validateExpert,
  type ExpertMetadata,
} from "../shared/expert-format";
import { avatarDataUriFromFile } from "./expert-avatar";
import {
  PACK_BIN_DIR,
  expertPackToMarkdown,
  loadTeamPack,
  readPackBundles,
  resolveExpertPackDir,
} from "./expert-pack";
import {
  expertBundlesRegistryPath,
  expertsRegistryPath,
  globalContextLayersDir,
  globalExpertsDir,
  globalExpertAssetsDir,
  globalExpertAvatarsDir,
  globalExpertBinDir,
  globalSkillsDir,
  teamsRegistryPath,
} from "./laji-paths";
import { expertsMarketCandidates, expertsMarketRoot, listMarketExpertsFromRoots } from "./experts-market";
import { expertTemplatesRoot } from "./expert-templates";
import { SkillsStore } from "./skills-store";

export type { ExpertCard, ExpertListView };

/** Shipped under `resources/packs/experts/`; installed + enabled on first packaged launch. */
const BUNDLED_EXPERT_IDS = [
  "software-developer",
  "code-reviewer",
  "implementation-planner",
  "security-auditor",
] as const;

interface ExpertsRegistryDoc {
  enabledIds?: string[];
  /** Legacy single-select; migrated to `enabledIds` on read. */
  activeId?: string | null;
}

interface ExpertsRegistry {
  enabledIds: string[];
}

/**
 * What an installed expert contributed to shared locations (`skills/`, `expert-assets/`,
 * `expert-avatars/`). Without this ledger, deleting a team pack would leave orphaned skills
 * behind and uninstalling a skill another pack still needs would break that pack silently.
 */
interface ExpertBundleRecord {
  skills: string[];
  assetsDir: string | null;
  /** Installed `bin/` directory. Optional: ledgers written before v3 have no such key. */
  binDir?: string | null;
  avatarFiles: string[];
  installedAt: string;
}

interface ExpertBundlesDoc {
  bundles: Record<string, ExpertBundleRecord>;
}

export interface ExpertsStoreOptions {
  appRoot: string;
  packaged: boolean;
}

export class ExpertsStore {
  /** Bundled `skills/` folders are installed through the skills store so the catalog agrees. */
  private readonly skills: SkillsStore;

  constructor(private readonly opts: ExpertsStoreOptions) {
    this.skills = new SkillsStore(opts);
  }

  /** Root of the shipped sample packs, or null when neither dev nor packaged build has them. */
  templatesRoot(): string | null {
    return expertTemplatesRoot(this.opts.appRoot, this.opts.packaged);
  }

  private bundledMarketExperts(): ExpertMarketEntry[] {
    const roots = expertsMarketCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => {
      try {
        return fs.existsSync(r);
      } catch {
        return false;
      }
    });
    const root = expertsMarketRoot(this.opts.appRoot, this.opts.packaged);
    return listMarketExpertsFromRoots(roots.length > 0 ? roots : [root]);
  }

  /**
   * Re-entrancy guard: installFromMarket() → market() → ensureBundledDefaults()
   * recursed forever (the pack is not saved until market() returns, so the
   * "not installed" check never flips). Each level rescanned every market root,
   * pinning startup for minutes until the stack overflowed and crashed the
   * main process with no window.
   */
  private ensuringBundledDefaults = false;

  /** Install bundled market packs and enable them when missing (dev + packaged first launch). */
  ensureBundledDefaults(): void {
    if (this.ensuringBundledDefaults) return;
    this.ensuringBundledDefaults = true;
    try {
      this.ensureBundledDefaultsInner();
    } finally {
      this.ensuringBundledDefaults = false;
    }
  }

  private ensureBundledDefaultsInner(): void {
    let marketIds: Set<string>;
    try {
      marketIds = new Set(this.bundledMarketExperts().map((e) => e.id));
    } catch {
      return;
    }
    const installedView = this.listInstalled();
    for (const id of BUNDLED_EXPERT_IDS) {
      if (!marketIds.has(id)) continue;
      try {
        // Enable-once semantics: seeding must never fight the user. Toggling a
        // bundled expert off used to flip back on at the next hub/composer
        // refresh because this path unconditionally re-enabled it.
        const installed = installedView.experts.some((e) => e.id === id);
        if (!installed) {
          this.installFromMarket(id);
          if (this.listInstalled().experts.some((e) => e.id === id)) {
            this.setEnabled(id, true);
          }
        }
      } catch {
        /* skip single pack; hub refresh may retry */
      }
    }
  }

  market(_refresh = false): ExpertMarketView {
    this.ensureBundledDefaults();
    const root = expertsMarketRoot(this.opts.appRoot, this.opts.packaged);
    const experts = this.bundledMarketExperts();
    return { root, catalog: "bundled", experts };
  }

  installFromMarket(id: string): ExpertSaveResult {
    const view = this.market(false);
    const entry = view.experts.find((e) => e.id === id);
    if (!entry) throw new Error(`market expert not found: ${id}`);
    if (entry.kind === "team") return this.installTeamPack(entry.path, entry.id);
    // A market entry can be a bare `.md` (hand-written pack) — only directories carry bundles.
    if (!fs.statSync(entry.path).isDirectory()) {
      return this.save(this.readMarketCompiled(entry.path));
    }
    return this.installSinglePack(entry.path);
  }

  /** Install a single-role pack dir: stage bundles, write the compiled persona, commit. */
  private installSinglePack(packDir: string): ExpertSaveResult {
    const meta = parseExpertMetadata(fs.readFileSync(path.join(packDir, EXPERT_METADATA_FILE), "utf8"));
    if (meta.kind === "team") return this.installTeamPack(packDir, meta.id);
    const staged = this.stagePack(packDir, meta);
    try {
      const res = this.save(staged.raw);
      this.commitBundles(meta.id, staged.record);
      return res;
    } catch (e) {
      // Never leave a half-installed bundle behind: the ledger was not written yet, so the
      // copied skills/assets/avatars are unreachable garbage unless we reclaim them here.
      this.reclaimBundle(staged.record, meta.id);
      throw e;
    }
  }

  /**
   * Install a team pack: the lead is written as the team's own expert file
   * (`custom--<teamId>.md`) and every member is written as a hidden
   * `team--<teamId>--<memberId>.md` so `builtin:subagent(agent: <member-id>)` resolves.
   * Member ids must not collide with a standalone expert id — two files declaring the
   * same `id:` make agentd's lookup ambiguous.
   */
  private installTeamPack(packDir: string, teamId: string): ExpertSaveResult {
    const pack = loadTeamPack(packDir);
    // Fail before anything is staged or written: a member id colliding with an
    // expert/another team's member means two `.md` files declaring the same
    // `id:` — agentd's lookup would become ambiguous. The error names the ids.
    const claimed = this.claimedIdsExceptTeam(teamId);
    const collisions = pack.team.members
      .filter((m) => m.id !== teamId && claimed.has(m.id))
      .map((m) => m.id);
    if (collisions.length > 0) {
      throw new Error(`team member id(s) collide with existing experts: ${collisions.join(", ")}`);
    }
    const staged = this.stagePack(packDir, pack.meta, {
      leadPersona: pack.memberPersonas.get(pack.team.lead) ?? pack.persona,
    });
    try {
      const dir = globalExpertsDir();
      fs.mkdirSync(dir, { recursive: true });

      const prev = this.readTeams()[teamId];
      if (prev) this.removeMemberFiles(teamId, prev);

      const teamDest = path.join(dir, customExpertFileName(teamId));
      fs.writeFileSync(teamDest, staged.raw, { mode: 0o644 });

      for (const member of pack.team.members) {
        if (member.id === teamId) throw new Error(`team member id collides with team id: ${member.id}`);
        const body = pack.memberPersonas.get(member.id) ?? "";
        const memberRaw = compileExpertMarkdown(
          {
            id: member.id,
            name: member.name,
            description: `${member.profession}（${pack.meta.name} 成员）`,
            files: { persona: "<inline>" },
            preset: member.preset ?? pack.meta.preset,
            tools: member.tools,
            when: [`由 ${pack.meta.name} 主理人委派的 ${member.profession} 任务`],
            not_when: ["不是该团队成员职责范围内的事，不要单独委派"],
          },
          body,
          { teamOwner: teamId, avatarFile: staged.memberAvatarFiles.get(member.id) },
        );
        fs.writeFileSync(path.join(dir, teamMemberFileName(teamId, member.id)), memberRaw, { mode: 0o644 });
      }

      const spec: TeamSpec = {
        lead: pack.team.lead,
        members: pack.team.members.map((m) => ({
          id: m.id,
          name: m.name,
          name_i18n: m.name_i18n,
          profession: m.profession,
          profession_i18n: m.profession_i18n,
          role: m.role ?? "member",
        })),
        routes: resolveRouteCards(pack.team.routes),
      };
      this.writeTeams({ ...this.readTeams(), [teamId]: spec });
      this.commitBundles(teamId, staged.record);
      return { id: teamId, path: teamDest };
    } catch (e) {
      this.reclaimBundle(staged.record, teamId);
      throw e;
    }
  }

  /**
   * Stage a pack's payload and compile it into the agentd-consumable `.md`.
   *
   * `skills/`, `assets/` and `bin/` must be on disk **before** compiling, because the generated
   * appendix prints their real absolute paths. The returned records are not in the ledger yet —
   * the caller commits them once the install is certain to succeed.
   *
   * The appendix is generated for every pack, not only teams: a single-role expert can ship
   * skills, reference assets and scripts just as well, and it is the installer — not the author —
   * that knows where they landed.
   */
  private stagePack(
    packDir: string,
    meta: ExpertMetadata,
    opts: { leadPersona?: string } = {},
  ): { raw: string; record: ExpertBundleRecord; memberAvatarFiles: Map<string, string> } {
    const staged = this.stageBundles(packDir, meta);
    const appendix = renderPackAppendix(resolveTeamSpec(meta), {
      assets: staged.assetPaths,
      assetsNote: meta.assetsNote,
      bins: staged.binPaths,
      binNote: meta.binNote,
      bundledSkills: staged.record.skills,
    });
    const persona = opts.leadPersona ?? this.readPersona(packDir, meta);
    return {
      raw: compileExpertMarkdown(meta, persona, {
        avatarFile: staged.avatarFile,
        appendix: appendix === "" ? undefined : appendix,
      }),
      record: staged.record,
      memberAvatarFiles: staged.memberAvatarFiles,
    };
  }

  private readPersona(packDir: string, meta: ExpertMetadata): string {
    const abs = path.join(packDir, meta.files.persona);
    if (!fs.existsSync(abs)) throw new Error(`missing persona file: ${meta.files.persona}`);
    return splitPersonaBody(fs.readFileSync(abs, "utf8"));
  }

  /**
   * Stage a pack's optional payload: copy `skills/` into the global skills catalog, `assets/`
   * under `expert-assets/<id>/`, and every declared avatar under `expert-avatars/`.
   * Nothing is committed to the ledger here — `commitBundles` does that once the install
   * is certain to succeed.
   */
  private stageBundles(
    packDir: string,
    meta: ExpertMetadata,
  ): {
    record: ExpertBundleRecord;
    avatarFile?: string;
    memberAvatarFiles: Map<string, string>;
    assetPaths: { rel: string; abs: string }[];
    binPaths: { rel: string; abs: string }[];
  } {
    const bundles = readPackBundles(packDir);
    const record: ExpertBundleRecord = {
      skills: [],
      assetsDir: null,
      binDir: null,
      avatarFiles: [],
      installedAt: new Date().toISOString(),
    };
    const memberAvatarFiles = new Map<string, string>();

    // Conflicts are checked before the previous install is torn down, so a pack that cannot
    // be installed cleanly leaves the working copy in place.
    const owned = new Set(this.readBundles().bundles[meta.id]?.skills ?? []);
    for (const skill of bundles.skills) {
      if (owned.has(skill.name)) continue;
      if (this.skills.isInstalled(skill.name)) {
        throw new Error(
          `pack ships skill \`${skill.name}\` but a skill with that name is already installed from another source — rename the folder under \`skills/\` or uninstall the existing skill first`,
        );
      }
    }

    this.cleanupBundles(meta.id);

    for (const skill of bundles.skills) {
      this.skills.upload(skill.dir, "global", null, "expert");
      record.skills.push(skill.name);
    }

    if (bundles.assetsRoot !== null && bundles.assets.length > 0) {
      const dest = path.join(globalExpertAssetsDir(), meta.id);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest, { recursive: true });
      for (const asset of bundles.assets) {
        const target = path.join(dest, path.relative(bundles.assetsRoot, asset.abs));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(asset.abs, target);
      }
      record.assetsDir = dest;
    }

    // Scripts are copied verbatim and never executed here. The executable bit is preserved
    // because a pack authored on POSIX loses it otherwise — but a chmod failure (Windows
    // filesystems, read-only mounts) must not fail the install: the runner is told the absolute
    // path, not the bit.
    const binPaths: { rel: string; abs: string }[] = [];
    if (bundles.bins.length > 0) {
      const dest = path.join(globalExpertBinDir(), meta.id);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest, { recursive: true });
      for (const bin of bundles.bins) {
        const rel = bin.rel.startsWith(`${PACK_BIN_DIR}/`) ? bin.rel.slice(PACK_BIN_DIR.length + 1) : path.basename(bin.rel);
        const target = path.join(dest, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(bin.abs, target);
        try {
          const mode = fs.statSync(bin.abs).mode;
          if (mode & 0o111) fs.chmodSync(target, mode & 0o777);
        } catch {
          /* best effort: the bit is a convenience, the absolute path is the contract */
        }
        binPaths.push({ rel: bin.rel, abs: target });
      }
      record.binDir = dest;
    }

    const avatarDir = globalExpertAvatarsDir();
    const copyAvatar = (relPath: string | undefined, fileName: string): string | undefined => {
      if (relPath === undefined) return undefined;
      const src = path.join(packDir, relPath);
      if (!fs.existsSync(src)) {
        throw new Error(`avatar file not found in pack: ${relPath}`);
      }
      fs.mkdirSync(avatarDir, { recursive: true });
      fs.copyFileSync(src, path.join(avatarDir, fileName));
      record.avatarFiles.push(fileName);
      return fileName;
    };

    const avatarFile = copyAvatar(meta.avatar, avatarFileName(meta.id, meta.avatar ?? ""));
    for (const member of meta.members ?? []) {
      const name = copyAvatar(member.avatar, memberAvatarFileName(meta.id, member.id, member.avatar ?? ""));
      if (name !== undefined) memberAvatarFiles.set(member.id, name);
    }

    return {
      record,
      avatarFile,
      memberAvatarFiles,
      binPaths,
      assetPaths: bundles.assets.map((a) => ({
        rel: a.rel,
        abs: path.join(globalExpertAssetsDir(), meta.id, path.relative(bundles.assetsRoot!, a.abs)),
      })),
    };
  }

  /** Flip `cleanupBundles` output into the ledger — called only after the install succeeded. */
  private commitBundles(expertId: string, record: ExpertBundleRecord): void {
    const doc = this.readBundles();
    doc.bundles[expertId] = record;
    this.writeBundles(doc);
  }

  /** Drop a previously committed ledger entry (used by `stageBundles` before re-installing). */
  private cleanupBundles(expertId: string): void {
    const doc = this.readBundles();
    const prev = doc.bundles[expertId];
    if (!prev) return;
    delete doc.bundles[expertId];
    this.writeBundles(doc);
    this.reclaimBundle(prev, expertId);
  }

  /** Remove an expert's footprint: its assets dir, avatars, and skills no other pack claims. */
  private reclaimBundle(prev: ExpertBundleRecord, expertId: string): void {
    if (prev.assetsDir) {
      fs.rmSync(prev.assetsDir, { recursive: true, force: true });
    }
    if (prev.binDir) {
      fs.rmSync(prev.binDir, { recursive: true, force: true });
    }
    for (const fileName of prev.avatarFiles) {
      const abs = path.join(globalExpertAvatarsDir(), fileName);
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
    }
    const stillClaimed = new Set<string>();
    for (const [id, rec] of Object.entries(this.readBundles().bundles)) {
      if (id === expertId) continue;
      for (const name of rec.skills) stillClaimed.add(name);
    }
    for (const name of prev.skills) {
      if (stillClaimed.has(name)) continue;
      try {
        this.skills.uninstall(name);
      } catch {
        /* best effort: a missing skill dir must not block uninstall */
      }
    }
  }

  private readBundles(): ExpertBundlesDoc {
    try {
      const raw = JSON.parse(fs.readFileSync(expertBundlesRegistryPath(), "utf8")) as Partial<ExpertBundlesDoc>;
      return {
        bundles: raw.bundles && typeof raw.bundles === "object" ? raw.bundles : {},
      };
    } catch {
      return { bundles: {} };
    }
  }

  private writeBundles(doc: ExpertBundlesDoc): void {
    fs.mkdirSync(path.dirname(expertBundlesRegistryPath()), { recursive: true });
    fs.writeFileSync(expertBundlesRegistryPath(), `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  }

  /** Bundle summary for the hub (which skills / how many assets / which scripts an expert brought). */
  bundleSummary(id: string): { skills: string[]; assetCount: number; bins: string[] } {
    const rec = this.readBundles().bundles[id];
    if (!rec) return { skills: [], assetCount: 0, bins: [] };
    let assetCount = 0;
    if (rec.assetsDir && fs.existsSync(rec.assetsDir)) {
      try {
        assetCount = countFiles(rec.assetsDir);
      } catch {
        assetCount = 0;
      }
    }
    // Reported back as pack-relative labels: the hub shows the pack's own layout, not the
    // machine-specific install path.
    const bins: string[] = [];
    if (rec.binDir && fs.existsSync(rec.binDir)) {
      try {
        for (const abs of listFiles(rec.binDir)) {
          const rel = path.relative(rec.binDir, abs).split(path.sep).join("/");
          bins.push(`${PACK_BIN_DIR}/${rel}`);
        }
      } catch {
        /* unreadable bin dir must not break a hub refresh */
      }
    }
    return { skills: rec.skills, assetCount, bins };
  }

  /**
   * Text of one pack script, for the hub's click-to-view viewer. Strictly read-only:
   * the rel path must carry the pack's own `bin/` prefix and resolve inside the pack's
   * script tree — this endpoint must never become a generic file reader.
   *
   * Installed copy first (it is what actually runs), then the pack source so a preview
   * works before install and for packs installed before `bin/` shipping existed.
   */
  readBin(id: string, rel: string): string {
    const rec = this.readBundles().bundles[id];
    if (rec?.binDir) {
      const prefix = `${PACK_BIN_DIR}/`;
      if (!rel.startsWith(prefix)) throw new Error(`invalid script path: ${rel}`);
      const root = path.resolve(rec.binDir);
      const abs = path.resolve(root, rel.slice(prefix.length));
      if (abs.startsWith(root + path.sep)) {
        let stat: fs.Stats | null = null;
        try {
          stat = fs.statSync(abs);
        } catch {
          /* installed copy missing — fall through to the pack source below */
        }
        if (stat?.isFile()) {
          if (stat.size > 512_000) throw new Error(`script too large to preview: ${rel}`);
          return fs.readFileSync(abs, "utf8");
        }
      }
    }
    const entry = this.market(false).experts.find((e) => e.id === id);
    if (!entry) throw new Error(`expert ${id} not found`);
    const dir = fs.statSync(entry.path).isFile()
      ? resolveExpertPackDir(entry.path)
      : entry.path;
    const bin = readPackBundles(dir).bins.find((b) => b.rel === rel);
    if (!bin) throw new Error(`script not found in expert ${id}: ${rel}`);
    const stat = fs.statSync(bin.abs);
    if (!stat.isFile()) throw new Error(`not a file: ${rel}`);
    if (stat.size > 512_000) throw new Error(`script too large to preview: ${rel}`);
    return fs.readFileSync(bin.abs, "utf8");
  }

  /**
   * `SKILL.md` text for one bundled skill.
   *
   * Installed catalog first: after install the pack's skills live there and are the copy the
   * model actually loads. Before install (market preview) fall back to the pack's own
   * `skills/<dir>/SKILL.md`, so the detail sheet can show the content without installing.
   */
  readSkill(id: string, name: string): string {
    try {
      return this.skills.readContent(name, "global", null);
    } catch {
      /* not in the catalog (never installed / uninstalled) — try the pack source below */
    }
    const entry = this.market(false).experts.find((e) => e.id === id);
    if (!entry) throw new Error(`expert ${id} not found`);
    const dir = fs.statSync(entry.path).isFile()
      ? resolveExpertPackDir(entry.path)
      : entry.path;
    const skill = readPackBundles(dir).skills.find((s) => s.name === name);
    if (!skill) throw new Error(`skill not found in expert ${id}: ${name}`);
    const file = path.join(skill.dir, "SKILL.md");
    const stat = fs.statSync(file);
    if (stat.size > 512_000) throw new Error(`skill too large to preview: ${name}`);
    return fs.readFileSync(file, "utf8");
  }

  /**
   * Resolve an installed avatar to a data URI. `exactFile` comes straight from the compiled
   * front matter; `prefix` covers team members, whose file name carries an extension that
   * front matter does not record (`<teamId>--<memberId>.<ext>`, so the stem is scanned).
   */
  private installedAvatar(exactFile?: string, prefix?: string): string | undefined {
    const dir = globalExpertAvatarsDir();
    if (exactFile !== undefined) {
      const exact = avatarDataUriFromFile(path.join(dir, exactFile));
      if (exact !== null) return exact;
    }
    if (prefix === undefined) return undefined;
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (path.parse(entry).name !== prefix) continue;
        const uri = avatarDataUriFromFile(path.join(dir, entry));
        if (uri !== null) return uri;
      }
    } catch {
      /* no avatars installed yet */
    }
    return undefined;
  }

  private removeMemberFiles(teamId: string, spec: TeamSpec): void {
    const dir = globalExpertsDir();
    for (const member of spec.members) {
      const dest = path.join(dir, teamMemberFileName(teamId, member.id));
      if (fs.existsSync(dest)) fs.unlinkSync(dest);
    }
  }

  private readTeams(): Record<string, TeamSpec> {
    try {
      const raw = JSON.parse(fs.readFileSync(teamsRegistryPath(), "utf8")) as {
        teams?: Record<string, TeamSpec>;
      };
      return raw.teams && typeof raw.teams === "object" ? raw.teams : {};
    } catch {
      return {};
    }
  }

  private writeTeams(teams: Record<string, TeamSpec>): void {
    fs.mkdirSync(path.dirname(teamsRegistryPath()), { recursive: true });
    fs.writeFileSync(teamsRegistryPath(), `${JSON.stringify({ teams }, null, 2)}\n`, { mode: 0o600 });
  }

  /** Team topology for hub rendering (`installFromMarket` persists it). */
  teamSpec(id: string): TeamSpec | undefined {
    return this.readTeams()[id];
  }

  readMarketBody(id: string): string {
    const view = this.market(false);
    const entry = view.experts.find((e) => e.id === id);
    if (!entry) throw new Error(`market expert not found: ${id}`);
    return this.readMarketCompiled(entry.path);
  }

  /** Install from local directory or .zip containing metadata.json + persona. */
  upload(sourcePath: string, confirmOverwrite = false): ExpertSaveResult {
    const packDir = resolveExpertPackDir(sourcePath);
    // The precheck is the hard gate, not just UI sugar: `confirmOverwrite` is the only
    // thing standing between a stray upload and a silently replaced expert (the seeded
    // defaults are `custom--` files too, and would not come back on their own).
    const pre = this.precheckUpload(packDir);
    if (pre.conflict === "plugin") throw new Error(`expert id conflicts with plugin pack: ${pre.id}`);
    if (pre.conflict !== "none" && !confirmOverwrite) {
      throw new Error(
        `expert id already in use: ${pre.id} — re-run the upload with overwrite confirmed`,
      );
    }
    if (pre.idCollisions.length > 0) {
      throw new Error(`id(s) already claimed by an installed expert or team member: ${pre.idCollisions.join(", ")}`);
    }
    return this.installSinglePack(packDir);
  }

  /**
   * Read-only look before the upload writes anything: which id the pack carries,
   * what that id currently belongs to, and whether any member id is already
   * claimed. Surfaces both failure modes *before* the confirm dialog instead of
   * as an error toast after the fact.
   */
  precheckUpload(sourcePath: string): ExpertUploadPrecheck {
    const packDir = resolveExpertPackDir(sourcePath);
    const meta = parseExpertMetadata(
      fs.readFileSync(path.join(packDir, EXPERT_METADATA_FILE), "utf8"),
    );
    const installed = this.listInstalled().experts.find((e) => e.id === meta.id);
    const conflict: ExpertUploadPrecheck["conflict"] = installed
      ? installed.custom
        ? BUNDLED_EXPERT_IDS.some((id) => id === meta.id)
          ? "bundled-default"
          : "own"
        : "plugin"
      : "none";
    const claimed = this.claimedIdsExceptTeam(meta.kind === "team" ? meta.id : null);
    const ids =
      meta.kind === "team"
        ? (resolveTeamSpec(meta)?.members.map((m) => m.id) ?? [])
        : [meta.id];
    const idCollisions = ids.filter((id) => id !== meta.id && claimed.has(id));
    if (meta.kind !== "team" && claimed.has(meta.id) && !installed) {
      // A standalone expert must not shadow a hidden team-member file either —
      // two `.md` files declaring the same `id:` makes agentd's lookup ambiguous.
      idCollisions.push(meta.id);
    }
    return { id: meta.id, name: meta.name, kind: meta.kind ?? "expert", conflict, idCollisions };
  }

  /**
   * Every id currently owned by an expert card or a team member file, minus the
   * given team's own holdings (re-uploading a team must not collide with itself).
   */
  private claimedIdsExceptTeam(excludeTeamId: string | null): Set<string> {
    const ids = new Set<string>();
    for (const e of this.listInstalled().experts) ids.add(e.id);
    for (const [teamId, spec] of Object.entries(this.readTeams())) {
      if (teamId === excludeTeamId) continue;
      for (const m of spec.members) ids.add(m.id);
    }
    return ids;
  }

  private readMarketCompiled(entryPath: string): string {
    const stat = fs.statSync(entryPath);
    if (stat.isDirectory()) {
      return expertPackToMarkdown(entryPath);
    }
    return fs.readFileSync(entryPath, "utf8");
  }

  list(): ExpertListView {
    this.ensureBundledDefaults();
    return this.listInstalled();
  }

  /** Installed experts only (no bundled seed — used by `ensureBundledDefaults`). */
  private listInstalled(): ExpertListView {
    const dir = globalExpertsDir();
    const reg = this.readRegistry();
    const teams = this.readTeams();
    const enabled = new Set(reg.enabledIds);
    const experts: ExpertCard[] = [];
    // Bundled skills are stored by name in the ledger; the catalog is where their one-liners
    // live, so read it once and map name → description (+ locale variants) for every card below.
    // includeExpertScoped: these skills are exactly the expert-scoped rows the hub list hides.
    const skillDescs = new Map<string, { description: string; description_i18n?: Record<string, string> }>();
    for (const s of this.skills.list(null, { includeExpertScoped: true }).skills) {
      if (s.description.trim() !== "")
        skillDescs.set(s.name, { description: s.description, description_i18n: s.descriptionI18n });
    }
    // Stream UI label lookup (delegate cards / wait rows) — includes hidden team members.
    const displayNames: Record<string, string> = {};
    const memberTeamIds: Record<string, string> = {};
    for (const [teamId, spec] of Object.entries(teams)) {
      for (const m of spec.members) {
        displayNames[m.id] = m.profession ? `${m.name} · ${m.profession}` : m.name;
        memberTeamIds[m.id] = teamId;
      }
    }
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).sort()) {
        if (!name.endsWith(".md")) continue;
        const filePath = path.join(dir, name);
        try {
          const parsed = parseExpert(fs.readFileSync(filePath, "utf8"));
          // Team-registry label (「姓名 · 职业」) wins over the bare file front-matter name.
          if (!displayNames[parsed.front.id]) displayNames[parsed.front.id] = parsed.front.name;
          // Team member files exist only so subagent(agent: <member-id>) resolves; hide them here.
          if (parsed.front.team) continue;
          const custom = name.startsWith("custom--");
          const pluginPrefix = custom ? "" : name.includes("--") ? (name.split("--")[0] ?? "") : "";
          const spec = parsed.front.kind === "team" ? teams[parsed.front.id] : undefined;
          const bundle = this.bundleSummary(parsed.front.id);
          // Hub-only presentation fields come back from the `display:` line; a hand-written
          // `.md` without one simply has none of them.
          const display = parsed.front.display;
          experts.push({
            id: parsed.front.id,
            name: parsed.front.name,
            description: parsed.front.description,
            fileName: name,
            pluginPrefix,
            custom,
            active: enabled.has(parsed.front.id),
            kind: parsed.front.kind === "team" ? "team" : undefined,
            memberCount: spec ? spec.members.length : undefined,
            lead: spec?.lead,
            domain: parsed.front.domain,
            domain_i18n: display?.domain_i18n,
            profession: display?.profession,
            profession_i18n: display?.profession_i18n,
            author: display?.author,
            tags: display?.tags,
            prompts: display?.prompts,
            defaultPrompt: display?.defaultPrompt,
            defaultPrompt_i18n: display?.defaultPrompt_i18n,
            avatar: this.installedAvatar(parsed.front.avatar),
            name_i18n: parsed.front.name_i18n,
            description_i18n: parsed.front.description_i18n,
            // Roster + routes come from the persisted topology (not the market) so a pack that
            // was uploaded locally — and therefore absent from `packs/experts/` — still renders
            // its members and gates instead of degrading to a lead-only card.
            members: spec?.members.map((m) => ({
              ...m,
              avatar: this.installedAvatar(undefined, memberAvatarPrefix(parsed.front.id, m.id)),
            })),
            routes: spec?.routes,
            bundledSkills:
              bundle.skills.length > 0
                ? bundle.skills.map((name) => ({
                    name,
                    description: skillDescs.get(name)?.description,
                    description_i18n: skillDescs.get(name)?.description_i18n,
                  }))
                : undefined,
            binNote: display?.binNote,
            binNote_i18n: display?.binNote_i18n,
            assetCount: bundle.assetCount > 0 ? bundle.assetCount : undefined,
            bundledBins: bundle.bins.length > 0 ? bundle.bins : undefined,
          });
        } catch {
          /* skip invalid pack file */
        }
      }
    }
    // Drop topology for teams whose files were removed by hand.
    const known = new Set(experts.map((e) => e.id));
    const staleTeams = Object.keys(teams).filter((id) => !known.has(id));
    if (staleTeams.length > 0) {
      const next = { ...teams };
      for (const id of staleTeams) delete next[id];
      this.writeTeams(next);
    }
    const enabledIds = reg.enabledIds.filter((id) => experts.some((e) => e.id === id));
    // member id → owning team display label (team name resolution needs displayNames filled first).
    const memberTeams: Record<string, string> = {};
    for (const [memberId, teamId] of Object.entries(memberTeamIds)) {
      const teamName = displayNames[teamId];
      if (teamName) memberTeams[memberId] = teamName;
    }
    return {
      expertsDir: dir,
      registryPath: expertsRegistryPath(),
      enabledIds,
      activeId: enabledIds[0] ?? null,
      experts,
      displayNames,
      memberTeams,
    };
  }

  read(id: string): string {
    const card = this.list().experts.find((e) => e.id === id);
    if (!card) throw new Error(`expert not found: ${id}`);
    return fs.readFileSync(path.join(globalExpertsDir(), card.fileName), "utf8");
  }

  save(raw: string, previousId?: string): ExpertSaveResult {
    const problem = validateExpert(raw);
    if (problem) throw new Error(problem);
    const parsed = parseExpert(raw);
    const id = parsed.front.id;
    const dir = globalExpertsDir();
    fs.mkdirSync(dir, { recursive: true });

    if (previousId && previousId !== id) {
      this.deleteCustom(previousId);
    }

    const fileName = customExpertFileName(id);
    const dest = path.join(dir, fileName);
    if (previousId && previousId === id) {
      const existing = this.list().experts.find((e) => e.id === id);
      if (existing && !existing.custom) throw new Error(`cannot overwrite plugin expert: ${id}`);
    } else if (fs.existsSync(dest)) {
      const existing = this.list().experts.find((e) => e.fileName === fileName);
      if (existing && !existing.custom) throw new Error(`expert id conflicts with plugin pack: ${id}`);
    }

    fs.writeFileSync(dest, raw.endsWith("\n") ? raw : `${raw}\n`, { mode: 0o644 });

    const reg = this.readRegistry();
    if (previousId && previousId !== id && reg.enabledIds.includes(previousId)) {
      const enabledIds = reg.enabledIds.map((x) => (x === previousId ? id : x));
      this.writeRegistry({ enabledIds });
    }

    return { id, path: dest };
  }

  delete(id: string): ExpertListView {
    const teams = this.readTeams();
    const spec = teams[id];
    this.deleteCustom(id);
    if (spec) {
      this.removeMemberFiles(id, spec);
      const next = { ...teams };
      delete next[id];
      this.writeTeams(next);
    }
    // Bundled skills / assets / avatars live outside the experts dir; reclaim them last so a
    // failure above leaves the ledger intact for a retry.
    this.cleanupBundles(id);
    const reg = this.readRegistry();
    if (reg.enabledIds.includes(id)) {
      this.writeRegistry({ enabledIds: reg.enabledIds.filter((x) => x !== id) });
    }
    return this.list();
  }

  private deleteCustom(id: string): void {
    const card = this.list().experts.find((e) => e.id === id);
    if (!card) throw new Error(`expert not found: ${id}`);
    if (!card.custom) throw new Error(`cannot delete plugin expert: ${id}`);
    const dest = path.join(globalExpertsDir(), card.fileName);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
  }

  setEnabled(id: string, enabled: boolean): ExpertListView {
    const view = this.listInstalled();
    if (!view.experts.some((e) => e.id === id)) {
      throw new Error(`expert not installed: ${id}`);
    }
    const reg = this.readRegistry();
    let enabledIds = [...reg.enabledIds];
    if (enabled) {
      if (!enabledIds.includes(id)) enabledIds.push(id);
    } else {
      enabledIds = enabledIds.filter((x) => x !== id);
    }
    this.writeRegistry({ enabledIds });
    return this.listInstalled();
  }

  /** @deprecated Use `setEnabled`; kept for older IPC callers. */
  setActive(id: string | null): ExpertListView {
    if (id === null) {
      this.writeRegistry({ enabledIds: [] });
      return this.list();
    }
    const reg = this.readRegistry();
    if (!reg.enabledIds.includes(id)) {
      return this.setEnabled(id, true);
    }
    return this.list();
  }

  clearActiveIfMissing(): void {
    const view = this.list();
    const enabledIds = view.enabledIds.filter((id) => view.experts.some((e) => e.id === id));
    if (enabledIds.length !== view.enabledIds.length) {
      this.writeRegistry({ enabledIds });
    }
  }

  private readRegistry(): ExpertsRegistry {
    try {
      const raw = JSON.parse(fs.readFileSync(expertsRegistryPath(), "utf8")) as ExpertsRegistryDoc;
      if (Array.isArray(raw.enabledIds)) {
        return { enabledIds: raw.enabledIds.filter((id) => typeof id === "string" && id.trim() !== "") };
      }
      const legacy = raw.activeId?.trim();
      return { enabledIds: legacy ? [legacy] : [] };
    } catch {
      return { enabledIds: [] };
    }
  }

  private writeRegistry(doc: ExpertsRegistry): void {
    fs.mkdirSync(path.dirname(expertsRegistryPath()), { recursive: true });
    fs.writeFileSync(expertsRegistryPath(), `${JSON.stringify({ enabledIds: doc.enabledIds }, null, 2)}\n`, {
      mode: 0o600,
    });
  }
}

export function removeExpertFiles(fileNames: string[]): void {
  for (const name of fileNames) {
    const dest = path.join(globalExpertsDir(), name);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
  }
}

/** Persona files may carry their own front matter; only the body belongs in the compiled expert. */
function splitPersonaBody(raw: string): string {
  return splitFrontMatter(raw).body;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir)) {
    const abs = path.join(dir, entry);
    if (fs.statSync(abs).isDirectory()) out.push(...listFiles(abs));
    else out.push(abs);
  }
  return out;
}

function countFiles(dir: string): number {
  return listFiles(dir).length;
}

export function removeContextLayerFiles(fileNames: string[]): void {
  for (const name of fileNames) {
    const dest = path.join(globalContextLayersDir(), name);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
  }
}
