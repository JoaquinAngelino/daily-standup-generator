import { test } from "node:test";
import assert from "node:assert/strict";
import { createSync, FILE } from "../src/sync.js";
import { EMPTY } from "../src/merge.js";
import { readEnvelope, unseal, deriveKey, seal, newSalt } from "../src/crypto.js";

const ITER = 100_000;
const group = (over = {}) => ({ id: "main", name: "", repos: [], output: "", ...over });
const make = ({ output = "", repos = [], tracker = [] } = {}) => ({
  ...EMPTY,
  groups: [group({ output, repos })],
  tracker: tracker.map((t) => ({ group: "main", ...t })),
});
const PASS = "correct horse";

function fakeRepo() {
  let n = 0;
  const repo = {
    files: {},
    get file() {
      return repo.files[FILE] ?? null;
    },
    branch: false,
    writes: 0,
    staleNext: null,
    async read(_, path) {
      if (path === FILE && repo.staleNext !== null) {
        const stale = repo.staleNext;
        repo.staleNext = null;
        return stale;
      }
      return repo.files[path] ? { ...repo.files[path] } : null;
    },
    async write(_, path, bytes, version) {
      if ((repo.files[path]?.version ?? null) !== version) throw Object.assign(new Error("conflict"), { conflict: true });
      repo.writes++;
      repo.files[path] = { version: `v${++n}`, bytes };
      return repo.files[path].version;
    },
    async ensureBranch() {
      repo.branch = true;
    },
  };
  return repo;
}

function device(repo, initial = {}, passphrase = PASS, { data, saved = null } = {}) {
  const dev = { data: data ?? make(initial), saved, statuses: [] };
  dev.sync = createSync({
    backend: repo,
    config: () => ({ ready: true, target: "o/r@data", passphrase }),
    local: () => structuredClone(dev.data),
    apply: (d) => {
      dev.data = structuredClone(d);
    },
    storage: { load: () => dev.saved, save: (m) => (dev.saved = m && structuredClone(m)) },
    onStatus: (s, err) => dev.statuses.push(err?.code ?? s),
    iterations: ITER,
    delay: 0,
  });
  return dev;
}

async function openFile(repo, path = FILE) {
  const env = readEnvelope(repo.files[path].bytes);
  return unseal(env, await deriveKey(PASS, env.salt, env.iterations));
}

async function sealed(value) {
  const salt = newSalt();
  return seal(value, await deriveKey(PASS, salt, ITER), salt, ITER);
}

test("first sync creates the branch and an encrypted file", async () => {
  const repo = fakeRepo();
  const a = device(repo, { output: "hello" });
  await a.sync.sync();
  assert.equal(repo.branch, true);
  assert.equal((await openFile(repo)).groups[0].output, "hello");
  assert.equal(new TextDecoder().decode(repo.file.bytes).includes("hello"), false);
  assert.equal(a.statuses.at(-1), "synced");
});

test("two devices merge their edits", async () => {
  const repo = fakeRepo();
  const a = device(repo, { tracker: [{ id: "t", title: "T", note: "" }] });
  await a.sync.sync();
  const b = device(repo);
  await b.sync.sync();
  assert.deepEqual(b.data.tracker, a.data.tracker);

  a.data.tracker[0].note = "from a";
  b.data.tracker[0].title = "from b";
  await a.sync.sync();
  await b.sync.sync();
  await a.sync.sync();
  assert.deepEqual(a.data.tracker, [{ id: "t", group: "main", title: "from b", note: "from a" }]);
  assert.deepEqual(b.data.tracker, a.data.tracker);
});

test("a write that lost the race re-reads and merges", async () => {
  const repo = fakeRepo();
  const a = device(repo, { tracker: [{ id: "x" }] });
  await a.sync.sync();
  const b = device(repo);
  await b.sync.sync();

  const realRead = repo.read;
  let first = true;
  repo.read = async (...args) => {
    const file = await realRead(...args);
    if (first) {
      first = false;
      a.data.tracker.push({ id: "fromA", group: "main" });
      await a.sync.sync();
    }
    return file;
  };
  b.data.tracker.push({ id: "fromB", group: "main" });
  await b.sync.sync();
  repo.read = realRead;
  assert.deepEqual((await openFile(repo)).tracker.map((t) => t.id).sort(), ["fromA", "fromB", "x"]);
});

test("a stale read of a replaced version does not undo newer data", async () => {
  const repo = fakeRepo();
  const a = device(repo, { output: "one" });
  await a.sync.sync();
  const old = { ...repo.file };
  a.data.groups[0].output = "two";
  await a.sync.sync();
  repo.staleNext = old;
  await a.sync.sync();
  assert.equal(a.data.groups[0].output, "two");
  repo.staleNext = null;
  await a.sync.sync();
  assert.equal(a.data.groups[0].output, "two");
});

test("a wrong passphrase is reported and nothing is written", async () => {
  const repo = fakeRepo();
  await device(repo, { output: "secret" }).sync.sync();
  const writes = repo.writes;
  const b = device(repo, { output: "mine" }, "wrong passphrase");
  await b.sync.sync();
  assert.equal(b.statuses.at(-1), "errSyncPassphrase");
  assert.equal(repo.writes, writes);
});

test("a short passphrase cannot create the file", async () => {
  const repo = fakeRepo();
  const a = device(repo, { output: "x" }, "short");
  await a.sync.sync();
  assert.equal(a.statuses.at(-1), "errSyncWeak");
  assert.equal(repo.file, null);
});

test("edits made during a sync stay and are reported unsynced", async () => {
  const repo = fakeRepo();
  const a = device(repo, { output: "one" });
  const realWrite = repo.write;
  repo.write = async (...args) => {
    a.data.groups[0].repos = ["o/typed"];
    return realWrite(...args);
  };
  await a.sync.sync();
  repo.write = realWrite;
  assert.deepEqual(a.data.groups[0].repos, ["o/typed"]);
  assert.equal(a.statuses.at(-1), "local");
  await a.sync.sync();
  assert.deepEqual((await openFile(repo)).groups[0].repos, ["o/typed"]);
});

test("upgrading carries the pre-groups file over without bringing back rows deleted elsewhere", async () => {
  const repo = fakeRepo();
  const lastSynced = { repos: ["o/r"], output: "old", trackerSort: "priority", rows: [{ id: "x", lane: "prs" }, { id: "y", lane: "prs" }], tracker: [{ id: "p", personal: true }] };
  // Another device deleted row x and saved before upgrading.
  repo.files["standup.enc"] = { version: "L1", bytes: await sealed({ ...lastSynced, rows: [{ id: "y", lane: "prs" }] }) };
  const migrated = {
    groups: [group({ repos: ["o/r"], output: "old" }), group({ id: "personal" })],
    trackerSort: "priority",
    rows: [{ id: "x", group: "main", lane: "prs" }, { id: "y", group: "main", lane: "prs" }],
    tracker: [{ id: "p", group: "personal" }],
  };
  const a = device(repo, {}, PASS, { data: migrated, saved: { target: "o/r@data", version: "L1", seen: [], base: lastSynced } });
  await a.sync.sync();
  const file = await openFile(repo);
  assert.deepEqual(file.rows.map((r) => r.id), ["y"]);
  assert.deepEqual(file.groups, migrated.groups);
  assert.deepEqual(file.tracker, [{ id: "p", group: "personal" }]);
  assert.equal(repo.files["standup.enc"].version, "L1", "the old file is left as is");

  // A tab still on the old version writes the old file; the new one ignores it.
  repo.files["standup.enc"] = { version: "L2", bytes: await sealed({ ...lastSynced, repos: [] }) };
  const b = device(repo);
  await b.sync.sync();
  await a.sync.sync();
  assert.deepEqual(b.data.groups, migrated.groups);
  assert.deepEqual(a.data.groups, migrated.groups);
});

test("a never-used device writes nothing", async () => {
  const repo = fakeRepo();
  const a = device(repo, {}, "short");
  await a.sync.sync();
  assert.equal(repo.file, null);
  assert.equal(a.statuses.at(-1), "synced");
});

test("a quick sync writes without reading first, and still merges on a conflict", async () => {
  const repo = fakeRepo();
  const a = device(repo, { output: "one" });
  await a.sync.sync();
  const b = device(repo);
  await b.sync.sync();

  const realRead = repo.read;
  let reads = 0;
  repo.read = (...args) => {
    reads++;
    return realRead(...args);
  };
  a.data.groups[0].output = "two";
  await a.sync.sync({ quick: true });
  assert.equal(reads, 0);
  assert.equal((await openFile(repo)).groups[0].output, "two");

  b.data.groups[0].repos = ["o/b"];
  await b.sync.sync({ quick: true });
  const [main] = (await openFile(repo)).groups;
  assert.deepEqual([main.output, main.repos], ["two", ["o/b"]]);
});
