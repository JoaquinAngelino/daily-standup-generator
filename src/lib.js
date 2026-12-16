export const ISSUE_SECTIONS = ["completed", "inProgress", "upcoming"];

export const SECTION_TITLES = {
  completed: "Completed",
  inProgress: "In Progress",
  upcoming: "Upcoming",
  prs: "PR Review",
};

export const NEXT_STAGE = { upcoming: "inProgress", inProgress: "completed" };

// Carries an item into the next stage, mapping its single ETA onto that stage's fields.
export function advanceRow(row, to) {
  const subtasks = (row.subtasks ?? []).map((s) =>
    to === "completed"
      ? { id: s.id, desc: s.desc ?? "", etaFrom: "", etaTo: s.eta ?? "" }
      : { id: s.id, desc: s.desc ?? "", eta: s.eta ?? "" },
  );
  const base = { id: row.id, ...(row.group && { group: row.group }), ref: row.ref ?? "", repo: row.repo ?? "", title: row.title ?? "", subtasks };
  return to === "completed"
    ? { ...base, etaFrom: "", etaTo: row.eta ?? "" }
    : { ...base, eta: row.eta ?? "" };
}

export const TRACKER_STAGES = ["notStarted", "inProgress", "done"];
export const TRACKER_SCOPES = ["group", "all"];
export const TASK_FLAGS = ["", "blocked", "waitingReview", "waitingInfo", "onHold"];
export const PRIORITIES = ["", "high", "medium", "low"];

const LEGACY_STATUS = {
  todo: ["notStarted", ""],
  doing: ["inProgress", ""],
  review: ["inProgress", "waitingReview"],
  blocked: ["inProgress", "blocked"],
  done: ["done", ""],
};

// Tasks saved before stages existed carry one `status` that mixed stage and flag.
export function migrateTask(task) {
  if (TRACKER_STAGES.includes(task.stage)) return task;
  const [stage, flag] = LEGACY_STATUS[task.status] ?? ["notStarted", ""];
  const { status, ...rest } = task;
  return { ...rest, stage, flag: rest.flag ?? flag };
}

export const standupLane = (task) =>
  task.kind === "pr" ? "prs" : { notStarted: "upcoming", inProgress: "inProgress", done: "completed" }[task.stage];

export function taskToRow(task, id) {
  const lane = standupLane(task);
  const base = { id, ...(task.group && { group: task.group }), ref: task.ref ?? "", repo: task.repo ?? "", title: task.title ?? "" };
  if (lane === "prs") return base;
  return lane === "completed"
    ? { ...base, subtasks: [], etaFrom: "", etaTo: task.eta ?? "" }
    : { ...base, subtasks: [], eta: task.eta ?? "" };
}

// Fixed ids, so devices that migrate on their own end up with the same groups. Their names start
// empty and show translated, so devices in different languages agree on them.
export const MAIN_GROUP = "main";
export const PERSONAL_GROUP = "personal";

export const newGroup = (id, name = "") => ({ id, name, repos: [], output: "" });

export function cleanGroups(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : [])
    .filter((g) => g && typeof g.id === "string" && !seen.has(g.id) && seen.add(g.id))
    .map((g) => ({
      id: g.id,
      name: typeof g.name === "string" ? g.name : "",
      repos: Array.isArray(g.repos) ? g.repos.filter((r) => typeof r === "string") : [],
      output: typeof g.output === "string" ? g.output : "",
    }));
}

// Data saved before groups had one repo list and output, and marked tasks outside work as `personal`.
export function legacyGroups({ repos, output, tracker = [] }) {
  const groups = cleanGroups([{ ...newGroup(MAIN_GROUP), repos, output }]);
  if (tracker.some((task) => task?.personal)) groups.push(newGroup(PERSONAL_GROUP));
  return groups;
}

export function ensureGroups(list) {
  const groups = cleanGroups(list);
  return groups.length ? groups : [newGroup(MAIN_GROUP)];
}

export function placeItem(item, groups) {
  const { personal, ...rest } = item;
  const wanted = rest.group ?? (personal ? PERSONAL_GROUP : MAIN_GROUP);
  return { ...rest, group: groups.some((g) => g.id === wanted) ? wanted : groups[0].id };
}

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

export function sortTasks(tasks, by) {
  if (by !== "priority" && by !== "eta") return tasks;
  const rank = (task) => PRIORITY_RANK[task.priority] ?? 3;
  const eta = (task) => task.eta || "9999";
  const byEta = (a, b) => eta(a).localeCompare(eta(b));
  const byRank = (a, b) => rank(a) - rank(b);
  return [...tasks].sort(by === "eta" ? (a, b) => byEta(a, b) || byRank(a, b) : (a, b) => byRank(a, b) || byEta(a, b));
}

export function itemState(node) {
  if (node.state === "MERGED") return "merged";
  if (node.state === "CLOSED") return "closed";
  return node.isDraft ? "draft" : "open";
}

const PR_ORDER = { open: 0, draft: 0, merged: 1, closed: 2 };

export const prKey = (pr) => `${pr.repo}#${pr.number}`.toLowerCase();

const people = (node) => ({ assignees: (node.assignees?.nodes ?? []).filter(Boolean).map((a) => a.login), author: node.author?.login ?? "" });

const REVIEW_STATE = { APPROVED: "approved", CHANGES_REQUESTED: "changes", COMMENTED: "commented", DISMISSED: "commented" };

// Pending requests plus people who already reviewed; bots and the author are left out.
export function reviewers(node) {
  const found = new Map();
  for (const review of node.latestReviews?.nodes ?? []) {
    const login = review?.author?.login;
    if (!login || review.author.__typename === "Bot" || login === node.author?.login || !REVIEW_STATE[review.state]) continue;
    found.set(login.toLowerCase(), { login, state: REVIEW_STATE[review.state] });
  }
  for (const request of node.reviewRequests?.nodes ?? []) {
    const login = request?.requestedReviewer?.login ?? request?.requestedReviewer?.slug;
    if (login) found.set(login.toLowerCase(), { login, state: "requested" });
  }
  return [...found.values()];
}

export function prInfo(node, repo = "") {
  const state = itemState(node);
  return {
    number: node.number,
    url: node.url,
    repo: node.repository?.nameWithOwner ?? repo,
    title: node.title ?? "",
    state,
    ...people(node),
    reviewers: reviewers(node),
  };
}

// Dedupes by repo and number, drops hidden keys, open PRs first.
export function mergePrs(detected, added = [], hidden = []) {
  const hide = new Set(hidden);
  const prs = new Map();
  for (const pr of [...detected, ...added]) if (!hide.has(prKey(pr))) prs.set(prKey(pr), pr);
  return [...prs.values()].sort((a, b) => (PR_ORDER[a.state] ?? 3) - (PR_ORDER[b.state] ?? 3));
}

// Closing links, manual Development links and PRs that mention the issue.
function linkedPrs(node) {
  const candidates = [
    ...(node.closedByPullRequestsReferences?.nodes ?? []),
    ...(node.timelineItems?.nodes ?? []).map((event) => event?.source ?? event?.subject),
  ];
  return mergePrs(candidates.filter((pr) => pr?.number && pr.url).map((pr) => prInfo(pr)));
}

// `node` is the issueOrPullRequest shape requested in github.js.
export function trackerInfo(node) {
  const kind = node.__typename === "PullRequest" ? "pr" : "issue";
  return {
    kind,
    title: node.title,
    state: itemState(node),
    ...people(node),
    ...(kind === "pr" ? { reviewers: reviewers(node) } : {}),
    prs: kind === "issue" ? linkedPrs(node) : [],
  };
}

// Moves `item` before `before` (or to the end) without mutating `list`.
export function reorder(list, item, before) {
  const rest = list.filter((x) => x !== item);
  const at = before ? rest.indexOf(before) : -1;
  return at < 0 ? [...rest, item] : [...rest.slice(0, at), item, ...rest.slice(at)];
}

// Puts `removed` items back into `now`, each after the neighbour it had in `before`.
export function restore(before, now, removed) {
  const out = [...now];
  const has = (item) => out.some((x) => x.id === item.id);
  before.forEach((item, i) => {
    if (!removed.includes(item) || has(item)) return;
    const prev = before.slice(0, i).reverse().find(has);
    out.splice(prev ? out.findIndex((x) => x.id === prev.id) + 1 : 0, 0, item);
  });
  return out;
}

export async function eachLimit(items, limit, run) {
  const queue = [...items];
  await Promise.all(Array.from({ length: limit }, async () => {
    while (queue.length) await run(queue.shift());
  }));
}

export function sameRef(a, b) {
  const x = parseRef(a.ref, a.repo);
  const y = parseRef(b.ref, b.repo);
  return Boolean(x && y) && x.number === y.number && x.repo.toLowerCase() === y.repo.toLowerCase();
}

export function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000);
}

const NAME = "[\\w.-]+";
const REPO_RE = new RegExp(`^${NAME}/${NAME}$`);
const URL_RE = new RegExp(`github\\.com/(${NAME}/${NAME})/(?:issues|pull)/(\\d+)`);
const SHORT_RE = new RegExp(`^(?:(${NAME}/${NAME})#|#)?(\\d+)$`);

export function parseRepoList(text) {
  const repos = String(text ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => REPO_RE.test(s));
  return [...new Set(repos)];
}

export function parseRef(input, fallbackRepo) {
  const value = String(input ?? "").trim();
  if (!value) return null;
  const url = URL_RE.exec(value);
  if (url) return { repo: url[1], number: Number(url[2]) };
  const short = SHORT_RE.exec(value);
  if (!short) return null;
  const repo = short[1] || fallbackRepo;
  return repo ? { repo, number: Number(short[2]) } : null;
}

export function formatDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  return m ? `${m[2]}-${m[3]}` : iso || "";
}

export function formatRange(from, to) {
  const a = formatDate(from);
  const b = formatDate(to);
  return a && b ? `${a} -> ${b}` : a || b;
}

// `pr` is the GraphQL PullRequest shape requested in github.js.
export function reviewStatus(pr) {
  if (pr.state === "MERGED") return "Merged";
  if (pr.state === "CLOSED") return "Closed";
  if (pr.isDraft) return "Draft";
  const states = (pr.latestOpinionatedReviews?.nodes ?? []).map((r) => r.state);
  if (states.includes("CHANGES_REQUESTED")) return "Changes Requested";
  if (states.includes("APPROVED")) return "Approved";
  return "Pending";
}

const MY_REVIEW = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes Requested",
  COMMENTED: "Commented",
  DISMISSED: "Dismissed",
  PENDING: "Not Submitted",
};

// The token owner's own review; empty on their own PRs.
export function myReviewStatus(pr) {
  if (pr.viewerDidAuthor) return "";
  // A later comment does not replace an approval or a change request.
  const opinion = pr.latestOpinionatedReviews?.nodes?.find((r) => r.viewerDidAuthor);
  const state = (opinion ?? pr.viewerLatestReview)?.state;
  // GitHub keeps unanswered requests on merged and closed PRs.
  if (state && pr.state === "OPEN" && pr.viewerLatestReviewRequest) return "Re-review Requested";
  return MY_REVIEW[state] ?? "Not Reviewed";
}

const CLOSING_RE = new RegExp(
  `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+(?:https://github\\.com/(${NAME}/${NAME})/issues/|(${NAME}/${NAME})?#)(\\d+)`,
  "i",
);

// Fallback for PRs whose closing issue GitHub did not link.
export function findIssueRef(pr, prRepo) {
  const body = pr.body || "";
  const closing = CLOSING_RE.exec(body);
  if (closing) return { repo: closing[1] || closing[2] || prRepo, number: Number(closing[3]) };
  const title = /\(#(\d+)\)/.exec(pr.title || "");
  if (title) return { repo: prRepo, number: Number(title[1]) };
  const url = new RegExp(`github\\.com/(${NAME}/${NAME})/issues/(\\d+)`).exec(body);
  if (url) return { repo: url[1], number: Number(url[2]) };
  const hash = /(?:^|[^\w&/])#(\d+)\b/.exec(body);
  if (hash) return { repo: prRepo, number: Number(hash[1]) };
  return null;
}

export function node(label, value, children = []) {
  return { label, value, children: children.filter((c) => c && c.value) };
}

// GitHub drops `<String>` as an unknown tag; inside code spans it is already safe.
const escapeTitle = (title) =>
  String(title ?? "").split(/(`+[^`]*`+)/).map((part, i) => (i % 2 ? part : part.replace(/<(?=[a-z/!?])/gi, "\\<"))).join("");
const unescapeTags = (text) => text.replaceAll("\\<", "<");

export const linkText = (item) => `[${item.number}](${item.url}) — ${escapeTitle(item.title)}`;

// GitHub's issues endpoint also serves pull requests.
export function issueNode(issue, children = []) {
  return node(issue.isPr ? "PR" : "GitHub Issue", linkText(issue), children);
}

function renderNode(n, depth) {
  return [
    `${"    ".repeat(depth)}- **${n.label}:** ${n.value}`,
    ...n.children.flatMap((c) => renderNode(c, depth + 1)),
  ];
}

export function toMarkdown(blocks) {
  return blocks
    .filter((b) => b.items.length)
    .map((b) => [`### <ins>${b.title}</ins>`, ...b.items.flatMap((i) => renderNode(i, 0))].join("\n"))
    .join("\n\n");
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function headingText(line) {
  const heading = /^#{1,6}\s+(.*)$/.exec(line);
  return heading && heading[1].replace(/<\/?ins>/g, "");
}

function inlineHtml(text) {
  return escapeHtml(unescapeTags(text))
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
}

// Renders the subset of Markdown the generator emits, so edits made in the textarea survive copy.
export function markdownToHtml(md) {
  const out = [];
  const indents = [];
  const closeTo = (indent) => {
    while (indents.length && indent < indents.at(-1)) {
      out.push("</li></ul>");
      indents.pop();
    }
  };
  for (const raw of String(md).split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const item = /^(\s*)[-*]\s+(.*)$/.exec(line);
    if (item) {
      const indent = item[1].replace(/\t/g, "    ").length;
      if (!indents.length || indent > indents.at(-1)) {
        out.push("<ul><li>");
        indents.push(indent);
      } else {
        closeTo(indent);
        if (indents.length) out.push("</li><li>");
        else {
          out.push("<ul><li>");
          indents.push(indent);
        }
      }
      out.push(inlineHtml(item[2]));
      continue;
    }
    closeTo(-1);
    const heading = headingText(line);
    if (heading !== null) out.push(`<div><b><i>${inlineHtml(heading)}</i></b></div>`);
    else if (line) out.push(`<div>${inlineHtml(line)}</div>`);
    else if (out.length && out.at(-1) !== "<br>") out.push("<br>");
  }
  closeTo(-1);
  return out.join("");
}

// Slack pastes this plain text over the HTML; it converts Markdown links itself, so they stay as is.
export function markdownToSlackText(md) {
  return String(md)
    .split("\n")
    .map((line) => {
      const heading = headingText(line);
      if (heading !== null) return `*_${heading}_*`;
      return unescapeTags(line)
        .replace(/\*\*(.+?)\*\*/g, "*$1*")
        .replace(/^(\s*)[-*]\s+/, "$1• ");
    })
    .join("\n");
}
