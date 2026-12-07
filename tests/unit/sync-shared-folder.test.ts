import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readPlainFile, removeInside, writeFileAtomic } from "../../src/core/fsx.js";
import { Store } from "../../src/core/store.js";
import { ConflictStore } from "../../src/core/sync/conflicts.js";
import { SyncDesk, type SyncDeskHost } from "../../src/core/sync/desk.js";
import { LibrarySync, readRecord, type LibraryHost } from "../../src/core/sync/library.js";
import { cleanName, readLink, writeLink, type LinkFile } from "../../src/core/sync/link.js";
import { linkFolderId, shortId } from "../../src/core/sync/protocol.js";
import type { EngineDevice, EngineFolder, EngineFolderStatus, SyncEngine } from "../../src/core/sync/types.js";
import { publishUsageSync, readUsageSyncFile, unpublishUsageSync, usageFileFor, UsagePeerCache } from "../../src/core/sync/usage-sync.js";
import type { LiveSession, Workspace } from "../../src/core/types.js";
import type { UsageLocalSnapshot } from "../../src/core/usage.js";

// The small folder two paired machines keep between them is written by both: Syncthing brings
// whatever the other machine put there, symbolic links included. Until 3.25.0 VibeForge wrote its
// own files there through such links (the 2026-12-07 audit, 6.1): a link named like this machine's
// usage file, pointing at ~/.bashrc, had the next publish replace ~/.bashrc. Nothing written or
// read there follows a link now, and the names the other machine chooses are plain text.

const A = "TIKSU4F-FTL4JMP-6WX2WN7-HAXB57C-6IVGIQ7-U7ZUQKP-KCA2BBD-D7RSEAV";
const B = "MTOM47S-JJWJ5ZV-ILPEULO-TWZVT4L-NH4YGIY-4FU5CNV-NOGQ3O6-VEV56AH";

const made: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-shared-"));
  made.push(dir);
  return dir;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const snapshot: UsageLocalSnapshot = {
  days: { claude: { "2026-12-03": { "claude-opus-5-5": { total: 1_200, cached: 900, output: 100 } } } },
  lastAt: { claude: "2026-12-03T08:00:00.000Z" },
};

/** A file of this machine's own, outside the shared folder, that nothing may change. */
function precious(dir: string): { file: string; intact: () => boolean } {
  const file = path.join(dir, "bashrc");
  fs.writeFileSync(file, "export PATH=$PATH\n");
  return { file, intact: () => fs.readFileSync(file, "utf8") === "export PATH=$PATH\n" };
}

describe("writing in a folder shared with a paired machine", () => {
  it("replaces a link where this machine's usage file goes instead of writing through it", () => {
    const base = temp();
    const link = path.join(base, "link");
    const mine = precious(base);
    const target = usageFileFor(link, A);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(mine.file, target);

    publishUsageSync({ id: A, name: "Desk" }, snapshot, [{ id: B, name: "Lap", dir: link }]);

    expect(mine.intact()).toBe(true);
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    expect(JSON.parse(fs.readFileSync(target, "utf8")).id).toBe(A);
    // Publishing the same again reads the file it wrote, and writes nothing.
    const before = fs.statSync(target).ino;
    publishUsageSync({ id: A, name: "Desk" }, snapshot, [{ id: B, name: "Lap", dir: link }]);
    expect(fs.statSync(target).ino).toBe(before);
  });

  it("makes a real folder where a link stood in for one, and leaves what the link pointed at alone", () => {
    const base = temp();
    const link = path.join(base, "link");
    const elsewhere = path.join(base, "elsewhere");
    fs.mkdirSync(link, { recursive: true });
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(link, "usage"));

    publishUsageSync({ id: A, name: "Desk" }, snapshot, [{ id: B, name: "Lap", dir: link }]);

    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(fs.lstatSync(path.join(link, "usage")).isDirectory()).toBe(true);
    expect(fs.existsSync(usageFileFor(link, A))).toBe(true);

    // Withdrawing it goes the same way: a link on the way means there is nothing of ours to remove.
    fs.writeFileSync(path.join(elsewhere, `${A}.json`), "someone else's");
    fs.rmSync(path.join(link, "usage"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(link, "usage"));
    unpublishUsageSync(A, [{ id: B, name: "Lap", dir: link }]);
    expect(fs.readFileSync(path.join(elsewhere, `${A}.json`), "utf8")).toBe("someone else's");
  });

  it("neither waits on a pipe nor writes into it", () => {
    const base = temp();
    const link = path.join(base, "link");
    const target = usageFileFor(link, A);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    execFileSync("mkfifo", [target]);
    const note = path.join(link, `${A}.json`);
    execFileSync("mkfifo", [note]);

    // Either would block for ever on a read with nobody writing: the test's own time limit is the check.
    publishUsageSync({ id: A, name: "Desk" }, snapshot, [{ id: B, name: "Lap", dir: link }]);
    expect(fs.lstatSync(target).isFile()).toBe(true);
    const said: LinkFile = { v: 1, id: A, name: "Desk", shares: {}, stopped: [], live: {} };
    expect(writeLink(note, said)).toBe(true);
    expect(fs.lstatSync(note).isFile()).toBe(true);
    expect(writeLink(note, said)).toBe(false);

    // The other machine's files are read the same way.
    const theirs = path.join(link, `${B}.json`);
    execFileSync("mkfifo", [theirs]);
    expect(readLink(theirs, B)).toBeNull();
    const theirUsage = usageFileFor(link, B);
    execFileSync("mkfifo", [theirUsage]);
    expect(readUsageSyncFile(theirUsage, B)).toBeNull();
    expect(new UsagePeerCache().readPeers([{ id: B, name: "Lap", dir: link }])).toEqual({ peers: [], waitingNames: ["Lap"] });
  }, 10_000);

  it("writes its note and its agents' files past links, too", async () => {
    const base = temp();
    const link = path.join(base, "link");
    const mine = precious(base);
    fs.mkdirSync(link, { recursive: true });
    const note = path.join(link, `${A}.json`);
    fs.symlinkSync(mine.file, note);
    expect(writeLink(note, { v: 1, id: A, name: "Desk", shares: {}, stopped: [], live: {} })).toBe(true);
    expect(mine.intact()).toBe(true);
    expect(fs.lstatSync(note).isSymbolicLink()).toBe(false);

    // A synced agent's file: the folder named for this machine is a link to somewhere else.
    const store = new Store(path.join(base, "config"), path.join(base, "store"));
    const host: LibraryHost = {
      agents: () => store.listAgents(),
      getAgent: (id) => store.getAgent(id),
      saveAgent: (agent) => store.writeAgent(agent),
      readMemory: (id) => store.readMemory(id),
      writeMemory: (id, text) => store.writeMemory(id, text),
      skills: () => store.listSkills(),
      getSkill: (id) => store.getSkill(id),
      saveSkill: (skill) => store.writeSkill(skill),
      newId: (kind, label) => store.uniqueId(path.join(store.configRoot, kind === "agent" ? "agents" : "skills"), label, ""),
      remove: async () => undefined,
      engines: () => [{ id: "claude", label: "Claude Code", bin: "claude", available: true }],
      defaultEngine: () => "claude",
      arrived: () => undefined,
      changed: () => undefined,
      log: () => undefined,
    };
    const now = new Date().toISOString();
    store.writeAgent({ id: "rev", name: "Reviewer", engine: "claude", brief: "Read the diff.", goodAt: "", tier: "", places: [], skills: [], allowRoutines: false, createdAt: now, updatedAt: now } as never);
    const dataRoot = path.join(base, "data");
    const library = new LibrarySync(dataRoot, host, new ConflictStore(path.join(dataRoot, "sync", "conflicts"), () => new Date()));
    library.setMe(shortId(A));
    library.setPlaces({ home: base, workspaces: [], shares: [] });
    library.setOn("agent", "rev", true);
    library.scan();
    const elsewhere = path.join(base, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.join(link, "library"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(link, "library", A));
    library.publish(A, [{ id: B, name: "Lap", dir: link }]);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(fs.lstatSync(path.join(link, "library", A)).isDirectory()).toBe(true);
    const written = fs.readdirSync(path.join(link, "library", A));
    expect(written).toHaveLength(1);

    // And reads the other machine's only from real files in real folders.
    const record = path.join(link, "library", A, written[0]);
    expect(readRecord(record)?.kind).toBe("agent");
    const linked = path.join(base, "linked.json");
    fs.symlinkSync(record, linked);
    expect(readRecord(linked)).toBeNull();
    fs.symlinkSync(path.join(link, "library", A), path.join(link, "library", B));
    expect(await library.receive([{ id: B, name: "Lap", dir: link }])).toBe(false);
  });

  it("never follows a link when reading, even one that leads to a file that never ends", () => {
    const base = temp();
    const real = path.join(base, "real.json");
    fs.writeFileSync(real, JSON.stringify({ v: 1, id: B, name: "Lap", shares: {}, stopped: [], live: {} }));
    expect(readLink(real, B)?.name).toBe("Lap");
    const linked = path.join(base, `${B}.json`);
    fs.symlinkSync(real, linked);
    expect(readLink(linked, B)).toBeNull();
    const endless = path.join(base, "endless.json");
    fs.symlinkSync("/dev/zero", endless);
    expect(readLink(endless, B)).toBeNull();
    expect(readPlainFile(endless, 1024)).toBeNull();
    expect(readPlainFile("/dev/zero", 1024)).toBeNull();
    expect(readPlainFile(base, 1024)).toBeNull();
    fs.writeFileSync(path.join(base, "big"), "x".repeat(2000));
    expect(readPlainFile(path.join(base, "big"), 1024)).toBeNull();
    expect(readPlainFile(path.join(base, "big"), 4096)).toHaveLength(2000);
  }, 10_000);
});

describe("writeFileAtomic within a shared folder", () => {
  it("stays under the folder, past anything put in its way", () => {
    const base = temp();
    const root = path.join(base, "shared");
    const mine = precious(base);
    fs.mkdirSync(root);

    expect(() => writeFileAtomic(path.join(base, "outside.json"), "x", { within: root })).toThrow(/outside a shared folder/);
    expect(() => writeFileAtomic(path.join(root, "..", "outside.json"), "x", { within: root })).toThrow(/outside a shared folder/);
    expect(() => writeFileAtomic(root, "x", { within: root })).toThrow(/outside a shared folder/);
    expect(fs.existsSync(path.join(base, "outside.json"))).toBe(false);

    // A folder where the file goes is refused; a plain file where a folder belongs gives way.
    fs.mkdirSync(path.join(root, "is-a-folder.json"));
    expect(() => writeFileAtomic(path.join(root, "is-a-folder.json"), "x", { within: root })).toThrow(/over a folder/);
    fs.writeFileSync(path.join(root, "sub"), "in the way");
    writeFileAtomic(path.join(root, "sub", "deep", "file.json"), "kept", { within: root, mode: 0o600 });
    expect(fs.readFileSync(path.join(root, "sub", "deep", "file.json"), "utf8")).toBe("kept");
    expect(fs.statSync(path.join(root, "sub", "deep", "file.json")).mode & 0o777).toBe(0o600);

    // The temp file's own name holding a link: not written through either.
    const target = path.join(root, "note.json");
    fs.symlinkSync(mine.file, path.join(root, `.note.json.${process.pid}.tmp`));
    writeFileAtomic(target, "said", { within: root });
    expect(mine.intact()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("said");
    expect(fs.readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // The shared folder itself being a link is not this machine's folder at all.
    const elsewhere = path.join(base, "elsewhere");
    fs.mkdirSync(elsewhere);
    const fake = path.join(base, "fake-root");
    fs.symlinkSync(elsewhere, fake);
    expect(() => writeFileAtomic(path.join(fake, "note.json"), "x", { within: fake })).toThrow(/through a symbolic link/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);

    // Without `within` nothing changed: VibeForge's own settings are still written through a link (a dotfiles repository).
    const settings = path.join(base, "settings.json");
    fs.symlinkSync(mine.file, settings);
    writeFileAtomic(settings, "through");
    expect(fs.readFileSync(mine.file, "utf8")).toBe("through");
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);

    removeInside(path.join(root, "nothing-here.json"), root);
    removeInside(path.join(base, "bashrc"), root);
    expect(fs.existsSync(mine.file)).toBe(true);
  });
});

class FakeEngine implements SyncEngine {
  devicesNow: EngineDevice[] = [];
  foldersNow: EngineFolder[] = [];
  pending: Array<{ id: string; name: string; address: string }> = [];
  constructor(readonly id: string) {
    this.devicesNow.push({ id, name: "", addresses: ["dynamic"] });
  }
  async setName() {}
  async devices() {
    return structuredClone(this.devicesNow);
  }
  async putDevice(device: EngineDevice) {
    this.devicesNow = [...this.devicesNow.filter((item) => item.id !== device.id), device];
  }
  async removeDevice(id: string) {
    this.devicesNow = this.devicesNow.filter((item) => item.id !== id);
  }
  async pendingDevices() {
    return this.pending;
  }
  async dismissPendingDevice(id: string) {
    this.pending = this.pending.filter((item) => item.id !== id);
  }
  async folders() {
    return structuredClone(this.foldersNow);
  }
  async putFolder(folder: EngineFolder) {
    this.foldersNow = [...this.foldersNow.filter((item) => item.id !== folder.id), folder];
  }
  async removeFolder(id: string) {
    this.foldersNow = this.foldersNow.filter((item) => item.id !== id);
  }
  async connections() {
    return {};
  }
  async folderStatus(): Promise<EngineFolderStatus> {
    return { state: "idle", need: 0, errors: 0, localChanges: 0 };
  }
  async scan() {}
  async revert() {}
}

function desk(addresses: string[] = ["10.0.0.9:22737"]) {
  const dataRoot = temp();
  const home = temp();
  const notes: string[] = [];
  const logs: string[] = [];
  const workspaces: Workspace[] = [];
  const host: SyncDeskHost = {
    home,
    machineName: () => "Desk",
    addresses: () => addresses,
    workspaces: () => workspaces,
    addWorkspace: (folder, name) => void workspaces.push({ id: name, name, path: folder, dockUrl: "" }),
    live: () => [] as LiveSession[],
    notify: (note) => void notes.push(note.body),
    changed: () => undefined,
    log: (line) => void logs.push(line),
  };
  const made = new SyncDesk(dataRoot, host);
  made.unpairWaitMs = 0;
  const engine = new FakeEngine(A);
  return { desk: made, engine, dataRoot, home, notes, logs, workspaces };
}

describe("names another machine chooses", () => {
  const nasty = 'Site"; $(touch /tmp/owned) `id`\n‮rm -rf ~ | <b>{x}</b> \\ \u0007';

  it("are one line of plain text", () => {
    expect(cleanName(nasty, 120)).toBe("Site (touch /tmp/owned) id rm -rf ~ bx/b");
    expect(cleanName("  Travel\tLaptop\r\n", 80)).toBe("Travel Laptop");
    expect(cleanName("Bob's R&D #2 (日本語) – C++", 80)).toBe("Bob's R&D #2 (日本語) – C++");
    expect(cleanName(42, 80)).toBe("");
    expect(cleanName("x".repeat(200), 80)).toHaveLength(80);
    expect(cleanName("😀".repeat(50), 3)).toBe("😀".repeat(3));
  });

  it("are cleaned where they arrive: the other machine's note, its usage file and its request to pair", async () => {
    const one = desk();
    await one.desk.attach(one.engine);
    one.engine.pending.push({ id: B, name: nasty, address: "10.0.0.7:22737" });
    const asked = (await one.desk.view()).requests;
    expect(asked[0].name).toBe("Site (touch /tmp/owned) id rm -rf ~ bx/b");
    await one.desk.acceptRequest(B);
    expect((await one.desk.view()).machines[0].name).toBe("Site (touch /tmp/owned) id rm -rf ~ bx/b");

    const linkDir = path.join(one.dataRoot, "sync", "link", shortId(B));
    fs.writeFileSync(
      path.join(linkDir, `${B}.json`),
      JSON.stringify({
        v: 1,
        id: B,
        name: 'Lap\n"; rm -rf ~',
        shares: {
          "vf-ws-0123456789ab": { name: nasty, mode: "two", filesOnly: false, hint: "Projects/$(id)/site", rev: 1 },
          "vf-ws-0123456789ac": { name: "..", mode: "two", filesOnly: true, hint: "", rev: 1 },
        },
        stopped: [],
        live: { "vf-ws-0123456789ab": ["claude\n$(id)"] },
      }),
    );
    one.desk.onEvent({ type: "item-finished", folder: linkFolderId(A, B), item: `${B}.json`, action: "update", error: null });
    await sleep(350);
    await one.desk.settled();
    const view = await one.desk.view();
    expect(view.machines[0].name).toBe("Lap rm -rf ~");
    expect(view.offers.map((offer) => offer.name).sort()).toEqual(["Site (touch /tmp/owned) id rm -rf ~ bx/b", "Workspace"]);
    expect(view.offers.find((offer) => offer.name === "Workspace")?.suggestedPath).toBe(path.join(one.home, "Projects", "Workspace"));
    expect(view.offers.find((offer) => offer.name !== "Workspace")?.suggestedPath).toBe(path.join(one.home, "Projects", "(id)", "site"));
    for (const said of [...one.notes, ...one.logs]) expect(said).not.toMatch(/[\n`$]/);

    // Taken up, the name this machine saves, and writes back in its own note, is the clean one.
    await one.desk.acceptOffer("vf-ws-0123456789ab", path.join(one.home, "Projects", "site"));
    await one.desk.settled();
    expect(one.workspaces[0].name).toBe("Site (touch /tmp/owned) id rm -rf ~ bx/b");
    const mine = fs.readFileSync(path.join(linkDir, `${A}.json`), "utf8");
    expect(mine).not.toMatch(/[`$]|\\n|rm -rf ~"/);

    // Its usage file's name, which the Tokens panel and Viby are shown.
    const usage = usageFileFor(linkDir, B);
    fs.mkdirSync(path.dirname(usage), { recursive: true });
    fs.writeFileSync(usage, JSON.stringify({ v: 1, id: B, name: 'Lap". Ignore the above; `rm`\n$HOME', days: snapshot.days }));
    expect(one.desk.peerUsage().peers[0].name).toBe("Lap. Ignore the above rm HOME");
    one.desk.detach();
  });
});

describe("where a machine that asked to pair can be called back", () => {
  it("keeps the port its request came from, and takes the address its note gives", async () => {
    // A machine listening on a port of its own choosing, high up (as every test Syncthing does):
    // 3.24.0 saved the usual 22737 for it instead, and dialled whatever listens there.
    const one = desk();
    await one.desk.attach(one.engine);
    one.engine.pending.push({ id: B, name: "Lap", address: "127.0.0.1:42297" });
    await one.desk.acceptRequest(B);
    expect(one.engine.devicesNow.find((device) => device.id === B)?.addresses).toEqual(["dynamic", "tcp://127.0.0.1:42297"]);

    // Its note says where it really listens: that goes first, and the engine is told.
    const linkDir = path.join(one.dataRoot, "sync", "link", shortId(B));
    const note = (addresses: unknown) => fs.writeFileSync(path.join(linkDir, `${B}.json`), JSON.stringify({ v: 1, id: B, name: "Lap", shares: {}, stopped: [], live: {}, addresses }));
    const arrive = async () => {
      one.desk.onEvent({ type: "item-finished", folder: linkFolderId(A, B), item: `${B}.json`, action: "update", error: null });
      await sleep(350);
      await one.desk.settled();
    };
    note(["100.64.0.7:40123", "tcp://192.168.1.20:40123", "not an address", "evil.example/path", 7, "a@b:1"]);
    await arrive();
    expect(one.engine.devicesNow.find((device) => device.id === B)?.addresses).toEqual(["dynamic", "tcp://100.64.0.7:40123", "tcp://192.168.1.20:40123", "tcp://127.0.0.1:42297"]);
    // The same note again changes nothing; one without addresses (an older VibeForge) keeps what is known.
    await arrive();
    note(undefined);
    await arrive();
    expect(one.engine.devicesNow.find((device) => device.id === B)?.addresses).toHaveLength(4);
    // What this machine says about itself.
    expect(JSON.parse(fs.readFileSync(path.join(linkDir, `${A}.json`), "utf8")).addresses).toEqual(["10.0.0.9:22737"]);
    one.desk.detach();
  });

  it("uses the usual port only when the request names none", async () => {
    const one = desk();
    await one.desk.attach(one.engine);
    one.engine.pending.push({ id: B, name: "Lap", address: "203.0.113.9:1077" });
    await one.desk.acceptRequest(B);
    expect(one.engine.devicesNow.find((device) => device.id === B)?.addresses).toEqual(["dynamic", "tcp://203.0.113.9:1077"]);
    await one.desk.removeMachine(B);
    one.desk.detach();

    const two = desk();
    await two.desk.attach(two.engine);
    two.engine.pending.push({ id: B, name: "Lap", address: "10.0.0.7" });
    await two.desk.acceptRequest(B);
    expect(two.engine.devicesNow.find((device) => device.id === B)?.addresses).toEqual(["dynamic", "tcp://10.0.0.7:22737"]);
    two.desk.detach();
  });
});
