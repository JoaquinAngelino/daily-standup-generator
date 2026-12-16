import { test } from "node:test";
import assert from "node:assert/strict";
import { EMPTY, merge3, snapshot, applySnapshot, normalize, hasContent } from "../src/merge.js";

const group = (over = {}) => ({ id: "main", name: "", repos: [], output: "", ...over });
const data = (over = {}) => ({ ...EMPTY, groups: [group()], ...over });
const ids = (list) => list.map((x) => x.id);

test("snapshot flattens lanes and drops device-only fields; applySnapshot restores them", () => {
  const row = { id: "a", group: "main", ref: "1", fetching: true };
  const state = {
    groups: [group({ repos: ["o/r"] })],
    group: "main",
    trackerSort: "eta",
    trackerScope: "all",
    sections: { completed: [], inProgress: [row], upcoming: [], prs: [] },
    tracker: [{ id: "t", group: "main", title: "T" }],
  };
  const snap = snapshot(state);
  assert.deepEqual(snap.rows, [{ id: "a", group: "main", ref: "1", lane: "inProgress" }]);
  assert.equal("trackerScope" in snap || "group" in snap, false);

  snap.rows[0].lane = "completed";
  snap.rows[0].title = "Moved";
  applySnapshot(state, snap);
  assert.deepEqual(state.sections.inProgress, []);
  assert.equal(state.sections.completed[0], row, "keeps the live object");
  assert.deepEqual(row, { id: "a", group: "main", ref: "1", fetching: true, title: "Moved" });
  assert.equal(state.trackerScope, "all");
});

test("applySnapshot keeps live group objects", () => {
  const live = group();
  const state = { groups: [live, group({ id: "g2" })], sections: { completed: [], inProgress: [], upcoming: [], prs: [] }, tracker: [] };
  applySnapshot(state, data({ groups: [group({ output: "new" })] }));
  assert.equal(state.groups[0], live);
  assert.deepEqual(state.groups, [group({ output: "new" })]);
});

test("merge3 takes each side's changes per field", () => {
  const base = data({ tracker: [{ id: "t", group: "main", title: "T", note: "" }] });
  const local = data({ groups: [group({ output: "mine" })], tracker: [{ id: "t", group: "main", title: "T", note: "n" }] });
  const remote = data({ groups: [group({ name: "Acme" })], tracker: [{ id: "t", group: "main", title: "T2", note: "" }] });
  const out = merge3(base, local, remote);
  assert.deepEqual(out.groups, [group({ name: "Acme", output: "mine" })]);
  assert.deepEqual(out.tracker, [{ id: "t", group: "main", title: "T2", note: "n" }]);
});

test("merge3 drops deletions unless the other side edited the item", () => {
  const base = data({ tracker: [{ id: "a", group: "main", n: 1 }, { id: "b", group: "main", n: 1 }] });
  const local = data({ tracker: [{ id: "b", group: "main", n: 1 }] });
  const remote = data({ tracker: [{ id: "a", group: "main", n: 1 }, { id: "b", group: "main", n: 2 }] });
  assert.deepEqual(merge3(base, local, remote).tracker, [{ id: "b", group: "main", n: 2 }]);

  const edited = data({ tracker: [{ id: "a", group: "main", n: 9 }, { id: "b", group: "main", n: 1 }] });
  assert.deepEqual(ids(merge3(base, local, edited).tracker), ["a", "b"]);
});

test("merge3 keeps both sides' additions and the side that reordered", () => {
  const task = (id) => ({ id, group: "main" });
  const base = data({ tracker: ["a", "b", "c"].map(task) });
  const local = data({ tracker: ["c", "a", "b"].map(task) });
  const remote = data({ tracker: ["a", "x", "b", "c"].map(task) });
  assert.deepEqual(ids(merge3(base, local, remote).tracker), ["c", "a", "x", "b"]);
});

test("merge3 moves a row between lanes and drops fields the move removed", () => {
  const base = data({ rows: [{ id: "a", group: "main", lane: "upcoming", eta: "2026-01-01", reportedOn: "x" }] });
  const local = data({ rows: [{ id: "a", group: "main", lane: "inProgress", eta: "2026-01-01" }] });
  assert.deepEqual(merge3(base, local, base).rows, [{ id: "a", group: "main", lane: "inProgress", eta: "2026-01-01" }]);
});

test("merge3 moves items of a group deleted on the other side to the first group", () => {
  const base = data({ groups: [group(), group({ id: "g2" })], tracker: [{ id: "t", group: "g2", n: 1 }] });
  const local = data({ groups: [group(), group({ id: "g2" })], tracker: [{ id: "t", group: "g2", n: 2 }] });
  const remote = data();
  const out = merge3(base, local, remote);
  assert.deepEqual(out.groups, [group()]);
  assert.deepEqual(out.tracker, [{ id: "t", group: "main", n: 2 }]);
});

test("a first sync takes the file's fields where this device has none", () => {
  const remote = data({ groups: [group({ name: "Acme", repos: ["o/r"], output: "y" })], tracker: [{ id: "r", group: "main" }] });
  assert.deepEqual(merge3(null, data(), remote).groups, remote.groups);

  const busy = data({ tracker: [{ id: "l", group: "main" }] });
  const out = merge3(null, busy, remote);
  assert.deepEqual(out.groups, remote.groups, "local tasks do not make empty fields win");
  assert.deepEqual(ids(out.tracker).sort(), ["l", "r"]);
});

test("a first sync keeps what this device set, and groups only it has", () => {
  const local = data({ groups: [group({ name: "Mine", repos: ["o/mine"] }), group({ id: "x", name: "Client X" })] });
  const remote = data({ groups: [group({ name: "Acme", repos: ["o/r"], output: "y" })] });
  assert.deepEqual(merge3(null, local, remote).groups, [group({ name: "Mine", repos: ["o/mine"], output: "y" }), group({ id: "x", name: "Client X" })]);
});

test("key order does not count as an edit", () => {
  const base = { rows: [{ id: "x", lane: "prs", group: "main" }, { id: "y", lane: "prs", group: "main" }] };
  const local = data({ rows: [{ id: "x", group: "main", lane: "prs" }, { id: "y", group: "main", lane: "prs" }] });
  const remote = data({ rows: [{ id: "y", lane: "prs", group: "main" }] });
  assert.deepEqual(ids(merge3(data(base), local, remote).rows), ["y"]);
});

test("when both sides delete the other's groups, Main comes back for the items", () => {
  const base = data({ groups: [group({ id: "a" }), group({ id: "b" })], tracker: [{ id: "t", group: "a", n: 1 }] });
  const local = data({ groups: [group({ id: "a" })], tracker: [{ id: "t", group: "a", n: 2 }] });
  const remote = data({ groups: [group({ id: "b" })], tracker: [{ id: "t", group: "a", n: 1 }] });
  const out = merge3(base, local, remote);
  assert.deepEqual(out.groups, [group()]);
  assert.deepEqual(out.tracker, [{ id: "t", group: "main", n: 2 }]);
});

test("hasContent ignores a built-in group nobody touched", () => {
  assert.equal(hasContent(data()), false);
  assert.equal(hasContent(data({ groups: [group({ name: "Acme" })] })), true);
  assert.equal(hasContent(data({ groups: [group(), group({ id: "x" })] })), true);
});

test("normalize reads a file written before groups", () => {
  const out = normalize({ repos: ["o/r"], output: "x", rows: [{ id: "a", lane: "prs" }], tracker: [{ id: "t", personal: true }] });
  assert.deepEqual(out.groups.map((g) => g.id), ["main", "personal"]);
  assert.equal(out.groups[0].output, "x");
  assert.equal(out.rows[0].group, "main");
  assert.deepEqual(out.tracker, [{ id: "t", group: "personal" }]);
});

test("a GitHub refresh does not bring back an item the other side deleted, an edit does", () => {
  const groups = [{ id: "main", name: "x", repos: [], output: "" }];
  const data = (tracker) => ({ groups, trackerSort: "priority", rows: [], tracker });
  const task = { id: "a", group: "main", ref: "1", title: "T", state: "open", note: "" };
  assert.deepEqual(merge3(data([task]), data([{ ...task, title: "T2", state: "closed" }]), data([])).tracker, []);
  assert.deepEqual(merge3(data([task]), data([]), data([{ ...task, state: "closed" }])).tracker, []);
  assert.equal(merge3(data([task]), data([{ ...task, note: "mine" }]), data([])).tracker.length, 1);
});

test("subtasks merge one by one", () => {
  const groups = [{ id: "main", name: "x", repos: [], output: "" }];
  const data = (subtasks) => ({ groups, trackerSort: "priority", tracker: [], rows: [{ id: "r", lane: "upcoming", group: "main", ref: "1", subtasks }] });
  const [a, b, c] = ["a", "b", "c"].map((id) => ({ id, desc: id, eta: "" }));
  const merged = merge3(data([a]), data([a, b]), data([{ ...a, eta: "2026-12-01" }, c])).rows[0].subtasks;
  assert.deepEqual(merged.map((s) => s.id).sort(), ["a", "b", "c"]);
  assert.equal(merged.find((s) => s.id === "a").eta, "2026-12-01");
});
