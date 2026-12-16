import { MAIN_GROUP, PERSONAL_GROUP, cleanGroups, ensureGroups, legacyGroups, placeItem } from "./lib.js";

// Synced data is a plain snapshot of the state; merges compare each side with the last synced snapshot.
const LANES = ["completed", "inProgress", "upcoming", "prs"];
const TRANSIENT = ["fetching"];

export const EMPTY = Object.freeze({ groups: [], trackerSort: "priority", rows: [], tracker: [] });

const clone = (value) => JSON.parse(JSON.stringify(value));
const sortKeys = (value) =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]))
      : value;
// Key order differs between copies built by different code paths, so it must not count as a change.
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
export const sameData = same;

function strip(item) {
  const copy = { ...item };
  TRANSIENT.forEach((key) => delete copy[key]);
  return copy;
}

export function snapshot(state) {
  return clone({
    groups: state.groups,
    trackerSort: state.trackerSort,
    rows: LANES.flatMap((lane) => state.sections[lane].map((row) => ({ ...strip(row), lane }))),
    tracker: state.tracker.map(strip),
  });
}

const items = (list) => (Array.isArray(list) ? list.filter((x) => x && typeof x === "object" && typeof x.id === "string") : []);

function regroup(data) {
  const groups = ensureGroups(data.groups);
  return { ...data, groups, rows: data.rows.map((r) => placeItem(r, groups)), tracker: data.tracker.map((t) => placeItem(t, groups)) };
}

export function normalize(data) {
  const rows = items(data?.rows).filter((row) => LANES.includes(row.lane));
  const tracker = items(data?.tracker);
  const trackerSort = typeof data?.trackerSort === "string" ? data.trackerSort : EMPTY.trackerSort;
  if (Array.isArray(data?.groups)) return { groups: cleanGroups(data.groups), trackerSort, rows, tracker };
  if (!data || (!rows.length && !tracker.length && !data.repos?.length && !data.output)) return { ...EMPTY, trackerSort };
  return regroup({ groups: legacyGroups({ repos: data.repos, output: data.output, tracker }), trackerSort, rows, tracker });
}

// A built-in group with nothing in it, which every device creates on its own.
const untouched = (data) => {
  const used = new Set([...data.rows, ...data.tracker].map((item) => item.group));
  return (g) => [MAIN_GROUP, PERSONAL_GROUP].includes(g.id) && !g.name && !g.repos.length && !g.output && !used.has(g.id);
};

export function hasContent(data) {
  const d = normalize(data);
  return d.rows.length > 0 || d.tracker.length > 0 || d.groups.some((g) => !untouched(d)(g));
}

// Writes `data` into the live state, keeping each object so open editors and pending work stay bound to it.
export function applySnapshot(state, data) {
  const fresh = regroup(clone(data));
  const live = new Map([...state.groups, ...Object.values(state.sections).flat(), ...state.tracker].map((obj) => [obj.id, obj]));
  const adopt = (item) => {
    const obj = live.get(item.id);
    if (!obj) return item;
    for (const key of Object.keys(obj)) if (!(key in item) && !TRANSIENT.includes(key)) delete obj[key];
    return Object.assign(obj, item);
  };
  state.groups = fresh.groups.map(adopt);
  state.trackerSort = fresh.trackerSort;
  for (const lane of LANES) {
    state.sections[lane] = fresh.rows.filter((row) => row.lane === lane).map(({ lane: _, ...row }) => adopt(row));
  }
  state.tracker = fresh.tracker.map(adopt);
}

const pick = (base, local, remote) => (same(local, base) ? remote : local);

// What the app fills in by itself: a refresh must not bring back an item the other side deleted.
const DERIVED = ["kind", "state", "assignees", "author", "reviewers", "prs", "status", "myReview", "reportedOn"];

function edited(item, base) {
  const own = (x) => {
    const copy = { ...x };
    DERIVED.forEach((key) => delete copy[key]);
    if (copy.ref) delete copy.title;
    return copy;
  };
  return !same(own(item), own(base));
}

function mergeItem(base, local, remote) {
  const out = {};
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const value = key === "subtasks" && Array.isArray(local[key]) && Array.isArray(remote[key])
      ? mergeList(items(base[key]), items(local[key]), items(remote[key]))
      : pick(base[key], local[key], remote[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

// Order follows whichever side reordered the items both had; the other side's new items keep their neighbour.
function mergeOrder(base, local, remote, keep) {
  const ids = (list) => list.map((x) => x.id);
  const shared = (list, other) => ids(list).filter((id) => other.some((x) => x.id === id));
  const localMoved = !same(shared(local, base), shared(base, local));
  const [primary, secondary] = localMoved ? [ids(local), ids(remote)] : [ids(remote), ids(local)];
  const order = primary.filter((id) => keep.has(id));
  secondary.forEach((id, i) => {
    if (!keep.has(id) || order.includes(id)) return;
    const before = secondary.slice(0, i).reverse().find((prev) => order.includes(prev));
    order.splice(before ? order.indexOf(before) + 1 : 0, 0, id);
  });
  return order;
}

function mergeList(base, local, remote) {
  const byId = (list) => new Map(list.map((x) => [x.id, x]));
  const [b, l, r] = [byId(base), byId(local), byId(remote)];
  const out = new Map();
  for (const id of new Set([...l.keys(), ...r.keys()])) {
    const [bi, li, ri] = [b.get(id), l.get(id), r.get(id)];
    if (li && ri) out.set(id, mergeItem(bi ?? {}, li, ri));
    // Deleted on one side: gone, unless the other side changed it since.
    else if (li && (!bi || edited(li, bi))) out.set(id, li);
    else if (ri && (!bi || edited(ri, bi))) out.set(id, ri);
  }
  return mergeOrder(base, local, remote, out).map((id) => out.get(id));
}

// With no last synced copy, empty fields lose to the file's; groups only one side has are kept.
function baseBeforeFirstSync(local, remote) {
  const inRemote = new Set(remote.groups.map((g) => g.id));
  const groups = local.groups.filter((g) => inRemote.has(g.id)).map((g) => ({ ...g, name: "", repos: [], output: "" }));
  return { ...EMPTY, groups };
}

// The last change wins per field of each item and subtask; edits to an item the other side deleted bring it back.
export function merge3(base, local, remote) {
  const [l, r] = [normalize(local), normalize(remote)];
  const b = base ? normalize(base) : baseBeforeFirstSync(l, r);
  return regroup({
    groups: mergeList(b.groups, l.groups, r.groups),
    trackerSort: pick(b.trackerSort, l.trackerSort, r.trackerSort),
    rows: mergeList(b.rows, l.rows, r.rows),
    tracker: mergeList(b.tracker, l.tracker, r.tracker),
  });
}
