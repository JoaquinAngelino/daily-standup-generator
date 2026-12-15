import {
  ISSUE_SECTIONS,
  SECTION_TITLES,
  NEXT_STAGE,
  advanceRow,
  parseRepoList,
  parseRef,
  formatDate,
  formatRange,
  myReviewStatus,
  reviewStatus,
  findIssueRef,
  node,
  issueNode,
  toMarkdown,
  markdownToHtml,
  markdownToSlackText,
  TRACKER_STAGES,
  TRACKER_SCOPES,
  MAIN_GROUP,
  PERSONAL_GROUP,
  newGroup,
  ensureGroups,
  legacyGroups,
  placeItem,
  migrateTask,
  standupLane,
  trackerInfo,
  prInfo,
  mergePrs,
  taskToRow,
  sameRef,
  reorder,
} from "./lib.js";
import { createClient, GitHubError } from "./github.js";
import { t, setLanguage, getLanguage, applyTranslations } from "./i18n.js";
import { TONE, $, reducedMotion, el, icon, iconButton, scrollToItem, dragHandle } from "./ui.js";
import { initTracker, renderTracker, refreshTracker } from "./tracker.js";
import { snapshot, applySnapshot } from "./merge.js";
import { createSync } from "./sync.js";

const STATE_KEY = "dsg.state.v1";
const TOKEN_KEY = "dsg.token";
const LANG_KEY = "dsg.lang";
const PASSPHRASE_KEY = "dsg.passphrase";
const SYNC_TARGET_KEY = "dsg.syncTarget";
const SYNC_META_KEY = "dsg.sync.v1";
const DEFAULT_BRANCH = "standup-data";
const SECTIONS = [...ISSUE_SECTIONS, "prs"];

function getStorage(kind) {
  try {
    const s = window[kind];
    s.getItem("");
    return s;
  } catch {
    return null;
  }
}
const local = getStorage("localStorage");
const session = getStorage("sessionStorage");

function read(store, key) {
  try {
    return store?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(store, key, value) {
  try {
    if (value == null) store?.removeItem(key);
    else store?.setItem(key, value);
  } catch {
    /* storage full or blocked: the app still works for this visit */
  }
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const uid = () => Math.random().toString(36).slice(2, 10);
const groupById = (id) => state.groups.find((g) => g.id === id) ?? state.groups[0];
const activeGroup = () => groupById(state.group);
const inGroup = (item) => item.group === state.group;
const laneRows = (key) => state.sections[key].filter(inGroup);
const defaultRepo = () => activeGroup().repos[0] ?? "";

const ROW_FACTORIES = {
  completed: () => ({ id: uid(), ref: "", repo: defaultRepo(), etaFrom: "", etaTo: "", subtasks: [] }),
  inProgress: () => ({ id: uid(), ref: "", repo: defaultRepo(), eta: "", subtasks: [] }),
  upcoming: () => ({ id: uid(), ref: "", repo: defaultRepo(), eta: "", subtasks: [] }),
  prs: () => ({ id: uid(), ref: "", repo: defaultRepo() }),
};

const SUBTASK_FACTORIES = {
  completed: () => ({ id: uid(), desc: "", etaFrom: "", etaTo: "" }),
  inProgress: () => ({ id: uid(), desc: "", eta: "" }),
  upcoming: () => ({ id: uid(), desc: "", eta: "" }),
};

function loadState() {
  let saved = {};
  try {
    saved = JSON.parse(read(local, STATE_KEY) ?? "{}") ?? {};
  } catch {
    saved = {};
  }
  const savedTracker = (Array.isArray(saved.tracker) ? saved.tracker : []).filter((r) => r && typeof r === "object");
  const groups = Array.isArray(saved.groups) && saved.groups.length
    ? ensureGroups(saved.groups)
    : legacyGroups({ ...saved, tracker: savedTracker });
  const sections = {};
  for (const key of SECTIONS) {
    const rows = saved.sections?.[key];
    sections[key] = (Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : []).map((r) => placeItem(r, groups));
    sections[key].forEach((r) => delete r.fetching);
  }
  const tracker = savedTracker.map(migrateTask).map((task) => placeItem(task, groups));
  tracker.forEach((r) => delete r.fetching);
  return {
    groups,
    group: groups.some((g) => g.id === saved.group) ? saved.group : groups[0].id,
    sections,
    tracker,
    trackerSort: ["priority", "eta", "manual"].includes(saved.trackerSort) ? saved.trackerSort : "priority",
    trackerScope: TRACKER_SCOPES.includes(saved.trackerScope) ? saved.trackerScope : "group",
    outputOpen: saved.outputOpen !== false,
  };
}

setLanguage(read(local, LANG_KEY) || (navigator.language?.startsWith("es") ? "es" : "en"));

const state = loadState();
const rowErrors = new Map();
const statuses = new Map();
let bannerText = null;
let pressedId = null;

function persist() {
  write(local, STATE_KEY, JSON.stringify(state));
}

function save() {
  persist();
  syncer.changed();
}

function readSecret(key) {
  return read(session, key) || read(local, key) || "";
}

const getToken = () => readSecret(TOKEN_KEY);
const groupTokenKey = (id) => `${TOKEN_KEY}.${id}`;
const tokenFor = (groupId) => readSecret(groupTokenKey(groupId)) || getToken();

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function loadSyncTarget() {
  const saved = parseJson(read(local, SYNC_TARGET_KEY));
  return { repo: typeof saved?.repo === "string" ? saved.repo : "", branch: saved?.branch || DEFAULT_BRANCH };
}

let syncTarget = loadSyncTarget();

function syncConfig() {
  const { repo, branch } = syncTarget;
  const token = getToken();
  const passphrase = readSecret(PASSPHRASE_KEY);
  return {
    repo,
    branch,
    token,
    passphrase,
    ready: Boolean(token && passphrase && parseRepoList(repo).length),
    target: `${repo.toLowerCase()}@${branch}`,
  };
}

function applySynced(data) {
  const before = state.groups.map((g) => g.id);
  applySnapshot(state, data);
  // A group deleted on another device leaves no way to reach its token here.
  before.filter((id) => !state.groups.some((g) => g.id === id)).forEach((id) => clearSecret(groupTokenKey(id)));
  if (!state.groups.some((g) => g.id === state.group)) state.group = state.groups[0].id;
  persist();
  paintGroups();
  render();
}

function describeSyncError(err) {
  if (err.code) return t(err.code);
  if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) {
    return t("errSyncAccess", { repo: syncTarget.repo });
  }
  return describeError(err);
}

function paintSync(status, err) {
  if (status === "error") return setStatus("#syncStatus", () => describeSyncError(err), "error");
  if (status === "synced") {
    const time = new Date();
    return setStatus("#syncStatus", () => t("syncedAt", { time: time.toLocaleTimeString(getLanguage(), { timeStyle: "short" }) }), "ok");
  }
  const key = { off: "syncOff", syncing: "syncing", local: "syncPending" }[status];
  setStatus("#syncStatus", () => t(key));
}

const syncer = createSync({
  backend: {
    read: (cfg, path) => createClient(cfg.token).readFile(cfg, path),
    write: (cfg, path, bytes, version) => createClient(cfg.token).writeFile(cfg, path, bytes, version),
    ensureBranch: (cfg) => createClient(cfg.token).ensureBranch(cfg),
  },
  config: syncConfig,
  local: () => snapshot(state),
  apply: applySynced,
  storage: {
    load: () => parseJson(read(local, SYNC_META_KEY)),
    save: (meta) => write(local, SYNC_META_KEY, meta && JSON.stringify(meta)),
  },
  onStatus: paintSync,
});

const isSpent = (row) => Boolean(row.reportedOn) && row.reportedOn < todayIso();

function field(obj, key, labelKey, { type = "text", options, placeholder, className = "", hideLabel = false, onCommit } = {}) {
  let control;
  const focusKey = `${obj.id}:${key}`;
  if (options) {
    control = el(
      "select",
      {
        "data-focus-key": focusKey,
        onchange: () => {
          obj[key] = control.value;
          save();
          onCommit?.();
        },
      },
      options.map(([value, label]) => el("option", { value, textContent: label })),
    );
    control.value = obj[key] ?? "";
  } else {
    control = el("input", {
      type,
      value: obj[key] ?? "",
      placeholder,
      spellcheck: false,
      "data-focus-key": focusKey,
      oninput: () => {
        obj[key] = control.value;
        save();
      },
    });
  }
  return el("label", { class: `field ${className}` }, [
    el("span", { class: hideLabel ? "sr-only" : "field-label", textContent: t(labelKey) }),
    control,
  ]);
}

function dateInput(obj, key, labelKey) {
  const input = el("input", {
    type: "date",
    value: obj[key] ?? "",
    class: obj[key] ? null : "is-empty",
    "aria-label": t(labelKey),
    "data-focus-key": `${obj.id}:${key}`,
    oninput: () => {
      obj[key] = input.value;
      input.classList.toggle("is-empty", !input.value);
      save();
    },
    onclick: () => {
      try {
        input.showPicker?.();
      } catch {
        /* picker unavailable: typing still works */
      }
    },
  });
  return input;
}

function metaGroup(labelKey, controls) {
  return el("span", { class: "meta-group" }, [el("span", { class: "meta-label", textContent: t(labelKey) }), ...controls]);
}

function metaFields(key, obj) {
  if (key === "prs") return [];
  if (key === "completed") {
    return [
      metaGroup("eta", [
        dateInput(obj, "etaFrom", "etaFrom"),
        el("span", { class: "meta-sep" }, [icon("arrow")]),
        dateInput(obj, "etaTo", "etaTo"),
      ]),
    ];
  }
  return [metaGroup("eta", [dateInput(obj, "eta", "eta")])];
}

function repoSelect(key, row) {
  const groupRepos = groupById(row.group).repos;
  if (!row.repo) row.repo = groupRepos[0] ?? "";
  const repos = [...groupRepos];
  if (row.repo && !repos.includes(row.repo)) repos.push(row.repo);
  if (repos.length < 2) return null;
  const select = el(
    "select",
    {
      class: "repo-select",
      "aria-label": t("repo"),
      "data-focus-key": `${row.id}:repo`,
      onchange: () => {
        row.repo = select.value;
        save();
        commitRef(key, row);
      },
    },
    repos.map((r) => el("option", { value: r, textContent: r })),
  );
  select.value = row.repo;
  return select;
}

function removeItem(list, item) {
  list.splice(list.indexOf(item), 1);
  rowErrors.delete(item.id);
  save();
  render();
}

function moveRow(from, row) {
  const to = NEXT_STAGE[from];
  const list = state.sections[from];
  list.splice(list.indexOf(row), 1);
  const moved = advanceRow(row, to);
  state.sections[to].push(moved);
  pressedId = moved.id;
  save();
  render();
  scrollToItem(moved.id);
  setTimeout(() => {
    pressedId = null;
  }, 800);
}

function reorderRow(key, row, beforeId) {
  const list = state.sections[key];
  state.sections[key] = reorder(list, row, list.find((r) => r.id === beforeId));
  save();
  render();
}

function stepRow(key, row, dir) {
  const list = laneRows(key);
  const j = list.indexOf(row) + dir;
  if (j < 0 || j >= list.length) return;
  reorderRow(key, row, (dir < 0 ? list[j] : list[j + 1])?.id ?? null);
}

function addRow(key) {
  const row = { ...ROW_FACTORIES[key](), group: state.group };
  state.sections[key].push(row);
  save();
  render();
  const input = document.querySelector(`[data-id="${row.id}"] .tape-input`);
  input?.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
  input?.focus({ preventScroll: true });
}

function titleState(key, row) {
  const error = rowErrors.get(row.id);
  if (error) return { text: error(), cls: "item-title is-error" };
  if (row.title) return { text: row.title, cls: row.fetching ? "item-title is-loading" : "item-title" };
  if (row.fetching) return { text: t("fetching"), cls: "item-title is-muted" };
  if (!row.ref?.trim()) return { text: t(key === "prs" ? "titleEmptyPr" : "titleEmpty"), cls: "item-title is-muted" };
  return { text: tokenFor(row.group) ? "" : t("titleNoToken"), cls: "item-title is-muted" };
}

function formatDay(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat(getLanguage(), { weekday: "short", day: "numeric", month: "short" }).format(new Date(y, m - 1, d));
}

function renderSubtasks(key, row) {
  return el(
    "div",
    { class: "subtasks" },
    row.subtasks.map((sub) =>
      el("div", { class: "subtask", "data-id": sub.id }, [
        field(sub, "desc", "description", { placeholder: t("description"), className: "f-desc", hideLabel: true }),
        ...metaFields(key, sub),
        iconButton("x", t("remove"), () => removeItem(row.subtasks, sub)),
      ]),
    ),
  );
}

function addSubtaskButton(key, row) {
  return el("button", {
    type: "button",
    class: "btn-text btn-small",
    onclick: () => {
      const sub = SUBTASK_FACTORIES[key]();
      row.subtasks.push(sub);
      save();
      render();
      document.querySelector(`[data-id="${sub.id}"] input`)?.focus();
    },
  }, [icon("plus"), el("span", { textContent: t("subtask") })]);
}

function renderRow(key, row) {
  const isPr = key === "prs";
  if (!isPr) row.subtasks ??= [];
  const spent = isSpent(row);
  const classes = ["item", rowErrors.has(row.id) && "is-error", spent && "is-spent", row.id === pressedId && "is-pressed"]
    .filter(Boolean)
    .join(" ");

  const tapeInput = el("input", {
    class: "tape-input",
    value: row.ref ?? "",
    placeholder: "#",
    autocomplete: "off",
    spellcheck: false,
    "aria-label": t(isPr ? "pr" : "issue"),
    "data-focus-key": `${row.id}:ref`,
    oninput: (e) => {
      row.ref = e.target.value;
      save();
    },
    onchange: () => commitRef(key, row),
    onkeydown: (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const isLast = laneRows(key).at(-1) === row;
      e.target.blur();
      if (isLast && row.ref.trim()) addRow(key);
    },
  });

  const title = titleState(key, row);
  const next = NEXT_STAGE[key];
  const actions = [];
  if (next) {
    actions.push(
      el("button", { type: "button", class: "btn", onclick: () => moveRow(key, row) }, [
        el("span", { class: `swatch swatch--${TONE[next]}`, "aria-hidden": "true" }),
        el("span", { textContent: t("moveTo", { stage: t(next) }) }),
      ]),
    );
  }
  if (key === "completed") {
    actions.push(el("button", { type: "button", class: "btn", textContent: t("clear"), onclick: () => removeItem(state.sections[key], row) }));
  }
  const removeX = key === "completed" ? null : iconButton("x", t("remove"), () => removeItem(state.sections[key], row));
  const marks = isPr && !rowErrors.has(row.id)
    ? [row.status && t("prStatus", { status: row.status }), row.myReview && t("myReview", { status: row.myReview })]
        .filter(Boolean)
        .map((textContent) => el("span", { class: "mark", textContent }))
    : [];

  const meta = [...metaFields(key, row), isPr ? null : addSubtaskButton(key, row)].filter(Boolean);

  return el("article", { class: classes, "data-id": row.id }, [
    dragHandle(t("dragHandle"), {
      lanes: () => [$(`[data-section="${key}"]`)],
      onDrop: (_, beforeId) => reorderRow(key, row, beforeId),
      step: (dir) => stepRow(key, row, dir),
      focusKey: `${row.id}:drag`,
    }),
    el("div", { class: "item-main" }, [
      el("label", { class: "tape item-tape" }, [tapeInput]),
      el("div", { class: "item-body" }, [
        el("p", { class: "item-headline" }, [el("span", { class: title.cls, textContent: title.text }), ...marks]),
        spent ? el("p", { class: "item-note", textContent: t("reportedOn", { date: formatDay(row.reportedOn) }) }) : null,
        repoSelect(key, row),
      ]),
      actions.length ? el("div", { class: "item-actions" }, actions) : null,
      removeX ? el("div", { class: "item-x" }, [removeX]) : null,
      meta.length ? el("div", { class: "item-meta" }, meta) : null,
    ]),
    isPr ? null : renderSubtasks(key, row),
  ]);
}

function renderLane(key) {
  const lane = $(`[data-section="${key}"]`);
  const rows = laneRows(key);
  const one = key === "prs" ? "countPr" : "countIssue";
  const many = key === "prs" ? "countPrs" : "countIssues";
  lane.querySelector(".lane-count").textContent = rows.length ? t(rows.length === 1 ? one : many, { count: rows.length }) : "";

  const tools = lane.querySelector(".lane-tools");
  tools.replaceChildren();
  const spentCount = key === "completed" ? rows.filter(isSpent).length : 0;
  if (spentCount) {
    tools.append(
      el("button", {
        type: "button",
        class: "btn",
        textContent: t("clearReported", { count: spentCount }),
        onclick: () => {
          state.sections.completed = state.sections.completed.filter((r) => !(inGroup(r) && isSpent(r)));
          save();
          render();
        },
      }),
    );
  }

  const list = lane.querySelector(".rows");
  list.replaceChildren(
    ...(rows.length
      ? rows.map((row) => renderRow(key, row))
      : [el("p", { class: "lane-empty", textContent: t(key === "prs" ? "emptyPrs" : "emptyIssues") })]),
  );
}

function render() {
  const active = document.activeElement;
  const focusKey = active?.dataset?.focusKey;
  let selection = null;
  try {
    if (focusKey && active.selectionStart != null) selection = [active.selectionStart, active.selectionEnd];
  } catch {
    selection = null;
  }

  SECTIONS.forEach(renderLane);
  renderTracker();

  if (focusKey) {
    const target = document.querySelector(`[data-focus-key="${focusKey}"]`);
    if (target && target !== document.activeElement) {
      target.focus({ preventScroll: true });
      try {
        if (selection) target.setSelectionRange(...selection);
      } catch {
        /* not a text control */
      }
    }
  }
}

function setStatus(sel, text, tone = "") {
  statuses.set(sel, { text, tone });
  paintStatus(sel);
}

function paintStatus(sel) {
  const { text, tone } = statuses.get(sel);
  const target = $(sel);
  target.textContent = text();
  target.dataset.tone = tone;
}

function setBanner(text) {
  bannerText = text;
  const banner = $("#banner");
  banner.hidden = !text;
  banner.textContent = text ? text() : "";
}

function describeError(err, ref = "") {
  if (!(err instanceof GitHubError)) return err.message;
  switch (err.status) {
    case 0: return t("errNetwork");
    case 401: return t("errUnauthorized");
    case 404: return t("errNotFound", { ref });
    case 429: return t("errRateLimited");
    default: return t("errApi", { message: err.message });
  }
}

// Per group, issues may appear once across the standup issue lanes, PRs once in PR Review, tasks once in the tracker.
function duplicatePlace(key, row, earlierOnly = false) {
  const pools = key === "tracker"
    ? TRACKER_STAGES.map((s) => [s, state.tracker.filter((task) => task.stage === s && task.group === row.group)])
    : (key === "prs" ? ["prs"] : ISSUE_SECTIONS).map((k) => [k, state.sections[k].filter((r) => r.group === row.group)]);
  for (const [place, list] of pools) {
    for (const other of list) {
      if (other === row) {
        if (earlierOnly) return null;
      } else if (sameRef(other, row)) return place;
    }
  }
  return null;
}

const duplicateError = (row, place) => () => t("errDuplicate", { ref: row.ref.trim(), place: t(place) });

function clearFetched(key, row) {
  row.title = "";
  if (key !== "tracker") {
    delete row.status;
    delete row.myReview;
  } else ["kind", "state", "assignees", "author", "reviewers", "prs"].forEach((field) => delete row[field]);
}

async function fetchTracker(client, ref, task) {
  const info = trackerInfo(await client.item(ref));
  if (info.kind !== "issue") return info;
  const added = await Promise.all(
    (task.addedPrs ?? []).map((r) =>
      client.item(r).then(
        (node) => (node.__typename === "PullRequest" ? prInfo(node, r.repo) : null),
        () => ({ ...r, url: `https://github.com/${r.repo}/pull/${r.number}`, state: "", title: "" }),
      ),
    ),
  );
  return { ...info, prs: mergePrs(info.prs, added.filter(Boolean), task.hiddenPrs) };
}

function setReview(row, pr) {
  row.status = reviewStatus(pr);
  row.myReview = myReviewStatus(pr);
}

function fetchFor(key, client, ref, row) {
  if (key === "prs") return client.pull(ref);
  return key === "tracker" ? fetchTracker(client, ref, row) : client.issue(ref);
}

async function commitRef(key, row) {
  const raw = (row.ref ?? "").trim();
  const ref = parseRef(raw, row.repo);
  rowErrors.delete(row.id);
  delete row.reportedOn;
  if (!raw) clearFetched(key, row);
  if (ref) {
    row.ref = String(ref.number);
    row.repo = ref.repo;
  }
  save();
  if (!raw) return render();
  if (!ref) {
    rowErrors.set(row.id, () => t("errBadRef"));
    return render();
  }
  const place = duplicatePlace(key, row);
  if (place) {
    rowErrors.set(row.id, duplicateError(row, place));
    return render();
  }
  const token = tokenFor(row.group);
  if (!token) return render();

  row.fetching = true;
  render();
  try {
    const item = await fetchFor(key, createClient(token), ref, row);
    if (row.ref === String(ref.number) && row.repo === ref.repo) {
      if (key === "tracker") Object.assign(row, item);
      else row.title = item.title;
      if (key === "prs") setReview(row, item);
    }
  } catch (err) {
    clearFetched(key, row);
    rowErrors.set(row.id, () => describeError(err, raw));
  } finally {
    delete row.fetching;
    save();
    render();
  }
}

function detailNodes(key, obj) {
  if (key === "completed") {
    return [node("ETA", formatRange(obj.etaFrom, obj.etaTo))];
  }
  return [node("ETA", formatDate(obj.eta))];
}

function subtaskNodes(key, row) {
  return (row.subtasks ?? [])
    .map((sub) => ({ desc: (sub.desc ?? "").trim(), details: detailNodes(key, sub) }))
    .filter(({ desc, details }) => desc || details.some((d) => d.value))
    .map(({ desc, details }) => node("Subtask description", desc || "—", details));
}

async function buildPrItem(row, ref, client, loadIssue) {
  const pr = await client.pull(ref);
  row.title = pr.title;
  setReview(row, pr);
  let issue = pr.closingIssuesReferences?.nodes?.[0];
  if (!issue) {
    const issueRef = findIssueRef(pr, ref.repo);
    if (issueRef) issue = await loadIssue(issueRef).catch(() => null);
  }
  return node("PR", `[${pr.number}](${pr.url}) — ${pr.title}`, [
    issue ? issueNode(issue) : null,
    node("Status", row.myReview ? `${row.status} (my review: ${row.myReview})` : row.status),
  ]);
}

async function buildItem(key, row, client, loadIssue) {
  const ref = parseRef(row.ref, row.repo);
  if (!ref) throw new Error(t("errBadRef"));
  if (key === "prs") return buildPrItem(row, ref, client, loadIssue);
  const issue = await loadIssue(ref);
  row.title = issue.title;
  return issueNode(issue, [...detailNodes(key, row), ...subtaskNodes(key, row)]);
}

function setBusy(busy) {
  const button = $("#generate");
  button.disabled = busy;
  button.classList.toggle("is-busy", busy);
  button.textContent = t(busy ? "generating" : "generate");
  $("#standupView").setAttribute("aria-busy", String(busy));
}

async function generate() {
  rowErrors.clear();
  setBanner(null);
  const groupId = state.group;
  const token = tokenFor(groupId);
  if (!token) {
    setBanner(() => t("errNoToken"));
    setSettingsOpen(true);
    $("#token").focus();
    render();
    return;
  }

  const client = createClient(token);
  const issueCache = new Map();
  const loadIssue = (ref) => {
    const cacheKey = `${ref.repo}#${ref.number}`.toLowerCase();
    if (!issueCache.has(cacheKey)) issueCache.set(cacheKey, client.issue(ref));
    return issueCache.get(cacheKey);
  };

  setBusy(true);
  const jobs = [];
  for (const key of SECTIONS) {
    for (const row of laneRows(key)) {
      if (!row.ref?.trim()) continue;
      const place = duplicatePlace(key, row, true);
      if (place) rowErrors.set(row.id, duplicateError(row, place));
      else jobs.push({ key, row, result: buildItem(key, row, client, loadIssue) });
    }
  }
  const results = await Promise.allSettled(jobs.map((job) => job.result));
  setBusy(false);

  const blocks = SECTIONS.map((key) => ({ title: SECTION_TITLES[key], items: [] }));
  let unauthorized = false;
  const today = todayIso();
  results.forEach((res, i) => {
    const { key, row } = jobs[i];
    if (res.status === "fulfilled") {
      blocks[SECTIONS.indexOf(key)].items.push(res.value);
      if (key === "completed") row.reportedOn ??= today;
    } else {
      unauthorized ||= res.reason?.status === 401;
      rowErrors.set(row.id, () => describeError(res.reason, row.ref.trim()));
    }
  });

  const markdown = toMarkdown(blocks);
  const group = state.groups.find((g) => g.id === groupId);
  if (group) group.output = markdown;
  if (state.group === groupId) $("#output").value = markdown;
  save();
  render();

  if (unauthorized) setBanner(() => t("errUnauthorized"));
  else if (rowErrors.size) {
    const count = rowErrors.size;
    setBanner(() => t("errSummary", { count }));
  }
}

// GitHub gets plain Markdown only: with HTML on the clipboard its editor may convert the paste.
function flashCopied(sel) {
  const button = $(sel);
  if (button.classList.contains("is-copied")) return;
  button.style.width = `${button.offsetWidth}px`;
  button.classList.add("is-copied");
  button.replaceChildren(icon("check"));
  setTimeout(() => {
    button.classList.remove("is-copied");
    button.style.width = "";
    button.textContent = t(button.dataset.i18n);
  }, 300);
}

async function copyOutput(target) {
  const markdown = $("#output").value.trim();
  if (!markdown) return;
  try {
    if (target === "slack" && window.ClipboardItem && navigator.clipboard?.write) {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([markdownToSlackText(markdown)], { type: "text/plain" }),
          "text/html": new Blob([markdownToHtml(markdown)], { type: "text/html" }),
        }),
      ]);
    } else {
      await navigator.clipboard.writeText(target === "slack" ? markdownToSlackText(markdown) : markdown);
    }
    setStatus("#copyStatus", () => t(target === "slack" ? "copiedSlack" : "copiedGithub"), "ok");
    flashCopied(target === "slack" ? "#copySlack" : "#copyGithub");
  } catch {
    setStatus("#copyStatus", () => t("copyFailed"), "error");
  }
}

// `isCurrent` drops a check that finished after the user moved to another group.
async function checkSecretToken(key, inputSel, statusSel, noneKey, isCurrent = () => true) {
  const token = readSecret(key);
  const input = $(inputSel);
  if (token) input.dataset.i18nPlaceholder = "tokenSavedPlaceholder";
  else delete input.dataset.i18nPlaceholder;
  input.placeholder = token ? t("tokenSavedPlaceholder") : "";
  if (!token) return setStatus(statusSel, () => t(noneKey));
  setStatus(statusSel, () => t("tokenChecking"));
  try {
    const user = await createClient(token).viewer();
    if (isCurrent()) setStatus(statusSel, () => t("tokenOk", { login: user.login }), "ok");
  } catch (err) {
    if (isCurrent()) setStatus(statusSel, () => describeError(err), "error");
  }
}

const checkToken = () => checkSecretToken(TOKEN_KEY, "#token", "#tokenStatus", "tokenNone");

function checkGroupToken() {
  const id = state.group;
  return checkSecretToken(groupTokenKey(id), "#groupToken", "#groupTokenStatus", "groupTokenNone", () => state.group === id);
}

function storeSecret(key, value) {
  const remember = $("#remember").checked;
  write(remember ? local : session, key, value);
  write(remember ? session : local, key, null);
}

function clearSecret(key) {
  write(local, key, null);
  write(session, key, null);
}

function takeToken(inputSel, key) {
  const input = $(inputSel);
  const value = input.value.trim();
  if (!value) return false;
  storeSecret(key, value);
  input.value = "";
  return true;
}

function saveToken() {
  if (!takeToken("#token", TOKEN_KEY)) return;
  checkToken();
  render();
  syncer.sync();
}

function forgetToken() {
  clearSecret(TOKEN_KEY);
  checkToken();
  render();
  syncer.sync();
}

function saveGroupToken() {
  if (!takeToken("#groupToken", groupTokenKey(state.group))) return;
  checkGroupToken();
  render();
}

function forgetGroupToken() {
  clearSecret(groupTokenKey(state.group));
  checkGroupToken();
  render();
}

function changeRemember() {
  for (const key of [TOKEN_KEY, PASSPHRASE_KEY, ...state.groups.map((g) => groupTokenKey(g.id))]) {
    const value = readSecret(key);
    if (value) storeSecret(key, value);
  }
}

function paintPassphrase() {
  const input = $("#passphrase");
  if (readSecret(PASSPHRASE_KEY)) input.dataset.i18nPlaceholder = "passphraseSaved";
  else delete input.dataset.i18nPlaceholder;
  input.placeholder = readSecret(PASSPHRASE_KEY) ? t("passphraseSaved") : "";
}

function savePassphrase() {
  const input = $("#passphrase");
  const value = input.value;
  if (!value) return;
  storeSecret(PASSPHRASE_KEY, value);
  input.value = "";
  paintPassphrase();
  syncer.recheck();
  syncer.sync();
}

function saveSyncTarget() {
  syncTarget = { repo: $("#syncRepo").value.trim(), branch: $("#syncBranch").value.trim() || DEFAULT_BRANCH };
  write(local, SYNC_TARGET_KEY, JSON.stringify(syncTarget));
  syncer.sync();
}

function stopSync() {
  syncer.stop();
  syncTarget = { repo: "", branch: DEFAULT_BRANCH };
  write(local, SYNC_TARGET_KEY, null);
  clearSecret(PASSPHRASE_KEY);
  $("#syncRepo").value = "";
  $("#syncBranch").value = DEFAULT_BRANCH;
  paintPassphrase();
}

function updateRepos() {
  activeGroup().repos = parseRepoList($("#repos").value);
  save();
}

function commitRepos() {
  updateRepos();
  render();
  const count = activeGroup().repos.length;
  setStatus("#reposStatus", () => (count ? t("reposSaved", { count }) : t("reposEmpty")), count ? "ok" : "error");
}

const DEFAULT_GROUP_NAMES = { [MAIN_GROUP]: "groupMain", [PERSONAL_GROUP]: "groupPersonal" };
const groupLabel = (g) => g.name || t(DEFAULT_GROUP_NAMES[g.id] ?? "unnamedGroup");

const groupItems = (id) => [...Object.values(state.sections).flat(), ...state.tracker].filter((item) => item.group === id);

function paintGroups() {
  const select = $("#group");
  select.replaceChildren(...state.groups.map((g) => el("option", { value: g.id, textContent: groupLabel(g) })));
  select.value = state.group;
  const group = activeGroup();
  const name = $("#groupName");
  if (document.activeElement !== name) name.value = group.name;
  name.placeholder = groupLabel({ ...group, name: "" });
  const repos = group.repos.join("\n");
  if (parseRepoList($("#repos").value).join("\n") !== repos) $("#repos").value = repos;
  if ($("#output").value !== group.output) $("#output").value = group.output;
  $("#deleteGroup").disabled = state.groups.length < 2;
}

function switchGroup(id) {
  state.group = id;
  rowErrors.clear();
  setBanner(null);
  statuses.delete("#reposStatus");
  $("#reposStatus").textContent = "";
  persist();
  paintGroups();
  checkGroupToken();
  render();
}

function addGroup() {
  const group = newGroup(uid(), t("newGroupName", { n: state.groups.length + 1 }));
  state.groups.push(group);
  save();
  switchGroup(group.id);
  setSettingsOpen(true);
  $("#groupName").focus();
  $("#groupName").select();
}

function renameGroup() {
  activeGroup().name = $("#groupName").value;
  save();
  $("#group").selectedOptions[0].textContent = groupLabel(activeGroup());
}

function deleteGroup() {
  if (state.groups.length < 2) return;
  const group = activeGroup();
  const count = groupItems(group.id).length;
  if (count && !window.confirm(t("confirmDeleteGroup", { name: groupLabel(group), count }))) return;
  state.groups = state.groups.filter((g) => g !== group);
  for (const key of SECTIONS) state.sections[key] = state.sections[key].filter((r) => r.group !== group.id);
  state.tracker = state.tracker.filter((task) => task.group !== group.id);
  clearSecret(groupTokenKey(group.id));
  save();
  switchGroup(state.groups[0].id);
}

let trackerRefreshed = false;

const inStandup = (task) =>
  (task.kind === "pr" ? ["prs"] : ISSUE_SECTIONS).some((key) =>
    state.sections[key].some((row) => row.group === task.group && sameRef(row, task)));

function addToStandup(task) {
  const lane = standupLane(task);
  const row = taskToRow(task, uid());
  state.sections[lane].push(row);
  pressedId = row.id;
  save();
  render();
  setTimeout(() => {
    pressedId = null;
  }, 800);
}

function applyView() {
  const tracker = location.hash === "#tracker";
  $("#standupView").hidden = tracker;
  $("#outputPanel").hidden = tracker || !state.outputOpen;
  $("#outputToggle").hidden = tracker;
  $("#outputToggle").setAttribute("aria-expanded", String(state.outputOpen));
  $("#trackerView").hidden = !tracker;
  if (tracker && !trackerRefreshed && state.groups.some((g) => tokenFor(g.id))) {
    trackerRefreshed = true;
    refreshTracker({ all: true });
  }
  document.querySelectorAll(".tab").forEach((tab) => {
    if (tab.getAttribute("href") === (tracker ? "#tracker" : "#standup")) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  });
}

function setSettingsOpen(open) {
  $("#settings").hidden = !open;
  $("#settingsToggle").setAttribute("aria-expanded", String(open));
}

function paintToday() {
  $("#today").textContent = new Intl.DateTimeFormat(getLanguage(), { weekday: "long", day: "numeric", month: "long" }).format(new Date());
}

function changeLanguage(lang) {
  write(local, LANG_KEY, setLanguage(lang));
  applyTranslations();
  paintGroups();
  paintToday();
  render();
  statuses.forEach((_, sel) => paintStatus(sel));
  setBanner(bannerText);
  if (!$("#generate").disabled) setBusy(false);
}

function init() {
  $("#language").value = getLanguage();
  new ResizeObserver(([entry]) => document.documentElement.style.setProperty("--topbar-h", `${entry.borderBoxSize[0].blockSize}px`)).observe($(".topbar"));

  paintGroups();
  $("#remember").checked = !read(session, TOKEN_KEY);
  setSettingsOpen(!tokenFor(state.group) || !activeGroup().repos.length);

  $("#settingsToggle").addEventListener("click", () => setSettingsOpen($("#settings").hidden));
  $("#outputToggle").addEventListener("click", () => {
    state.outputOpen = !state.outputOpen;
    save();
    applyView();
  });
  $("#language").addEventListener("change", (e) => changeLanguage(e.target.value));
  $("#token").addEventListener("change", saveToken);
  $("#token").addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveToken();
  });
  $("#remember").addEventListener("change", changeRemember);
  $("#forgetToken").addEventListener("click", forgetToken);
  $("#syncRepo").value = syncTarget.repo;
  $("#syncBranch").value = syncTarget.branch;
  $("#syncRepo").addEventListener("change", saveSyncTarget);
  $("#syncBranch").addEventListener("change", saveSyncTarget);
  $("#passphrase").addEventListener("change", savePassphrase);
  $("#passphrase").addEventListener("keydown", (e) => {
    if (e.key === "Enter") savePassphrase();
  });
  $("#syncNow").addEventListener("click", () => syncer.sync());
  $("#stopSync").addEventListener("click", stopSync);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") syncer.refresh();
    else if (syncConfig().ready && syncer.dirty()) syncer.sync();
  });
  $("#repos").addEventListener("input", updateRepos);
  $("#repos").addEventListener("change", commitRepos);
  $("#generate").addEventListener("click", generate);
  $("#copySlack").addEventListener("click", () => copyOutput("slack"));
  $("#copyGithub").addEventListener("click", () => copyOutput("github"));
  $("#output").addEventListener("input", (e) => {
    activeGroup().output = e.target.value;
    save();
  });
  $("#group").addEventListener("change", (e) => switchGroup(e.target.value));
  $("#newGroup").prepend(icon("plus"));
  $("#newGroup").addEventListener("click", addGroup);
  $("#groupName").addEventListener("input", renameGroup);
  $("#groupToken").addEventListener("change", saveGroupToken);
  $("#groupToken").addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveGroupToken();
  });
  $("#forgetGroupToken").addEventListener("click", forgetGroupToken);
  $("#deleteGroup").addEventListener("click", deleteGroup);
  document.querySelectorAll("[data-section]").forEach((section) => {
    const button = section.querySelector("[data-add]");
    button.prepend(icon("plus"));
    button.addEventListener("click", () => addRow(section.dataset.section));
  });

  initTracker({
    state,
    save,
    render,
    uid,
    today: todayIso,
    defaultRepo,
    hasError: (id) => rowErrors.has(id),
    removeItem,
    commitRef,
    titleState,
    client: (task) => {
      const token = tokenFor(task.group);
      return token ? createClient(token) : null;
    },
    persist,
    groupLabel,
    describeError,
    repoSelect,
    inStandup,
    addToStandup,
  });
  window.addEventListener("hashchange", applyView);
  applyView();

  applyTranslations();
  paintToday();
  render();
  checkToken();
  checkGroupToken();
  paintPassphrase();
  if (syncConfig().ready) syncer.sync();
  else paintSync("off");
}

init();
