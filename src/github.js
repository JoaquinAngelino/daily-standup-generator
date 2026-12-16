import { toB64, fromB64 } from "./crypto.js";

const API = "https://api.github.com";

const PR_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number title url state isDraft body
      viewerDidAuthor
      viewerLatestReview { state }
      viewerLatestReviewRequest { id }
      latestOpinionatedReviews(first: 50) { nodes { state viewerDidAuthor } }
      closingIssuesReferences(first: 1) { nodes { number title url } }
    }
  }
}`;

const ITEM_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue {
        number title url state
        assignees(first: 10) { nodes { login } }
        closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { ...LinkedPr } }
        timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT]) {
          nodes {
            ... on CrossReferencedEvent { source { ...LinkedPr } }
            ... on ConnectedEvent { subject { ...LinkedPr } }
          }
        }
      }
      ... on PullRequest {
        number title url state isDraft
        author { login }
        repository { nameWithOwner }
        assignees(first: 10) { nodes { login } }
        reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
        latestReviews(first: 10) { nodes { state author { __typename login } } }
      }
    }
  }
}

fragment LinkedPr on PullRequest {
  number title url state isDraft
  author { login }
  repository { nameWithOwner }
  assignees(first: 5) { nodes { login } }
  reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
  latestReviews(first: 10) { nodes { state author { __typename login } } }
}`;

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// Links to repos the token cannot read come back as errors next to otherwise complete data.
const OPTIONAL_FIELDS = ["closingIssuesReferences", "closedByPullRequestsReferences", "timelineItems", "reviewRequests"];
const isOptional = (error) => error.path?.some((part) => OPTIONAL_FIELDS.includes(part));

export function createClient(token) {
  async function request(path, init = {}) {
    let res;
    try {
      res = await fetch(API + path, {
        ...init,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(init.body && { "Content-Type": "application/json" }),
        },
      });
    } catch {
      throw new GitHubError("Network error", 0);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const limited = res.headers.get("x-ratelimit-remaining") === "0";
      throw new GitHubError(body.message || res.statusText, limited ? 429 : res.status);
    }
    return body;
  }

  const found = (promise) => promise.catch((err) => (err.status === 404 ? null : Promise.reject(err)));
  const contents = (repo, path) => `/repos/${repo}/contents/${encodeURIComponent(path)}`;

  async function graphql(query, { repo, number }, pick) {
    const [owner, name] = repo.split("/");
    const body = await request("/graphql", {
      method: "POST",
      body: JSON.stringify({ query, variables: { owner, name, number } }),
    });
    const errors = (body.errors ?? []).filter((e) => !isOptional(e));
    if (errors.length) {
      const status = { NOT_FOUND: 404, RATE_LIMITED: 429 };
      throw new GitHubError(errors[0].message, errors.map((e) => status[e.type]).find(Boolean) ?? 400);
    }
    const node = body.data?.repository && pick(body.data.repository);
    if (!node) throw new GitHubError("Not Found", 404);
    return node;
  }

  return {
    viewer: () => request("/user"),

    async issue({ repo, number }) {
      const i = await request(`/repos/${repo}/issues/${number}`);
      return { number: i.number, title: i.title, url: i.html_url, isPr: Boolean(i.pull_request) };
    },

    pull: (ref) => graphql(PR_QUERY, ref, (repo) => repo.pullRequest),

    item: (ref) => graphql(ITEM_QUERY, ref, (repo) => repo.issueOrPullRequest),

    async readFile({ repo, branch }, path) {
      const file = await found(request(`${contents(repo, path)}?ref=${encodeURIComponent(branch)}`, { cache: "no-store" }));
      return file && { version: file.sha, bytes: fromB64(file.content.replace(/\s/g, "")) };
    },

    async writeFile({ repo, branch }, path, bytes, version) {
      const body = JSON.stringify({ message: "Update standup data", content: toB64(bytes), branch, ...(version && { sha: version }) });
      try {
        // keepalive lets a save started as the tab closes finish; browsers cap its body at 64 KB.
        return (await request(contents(repo, path), { method: "PUT", body, keepalive: body.length < 60_000 })).content.sha;
      } catch (err) {
        err.conflict = err.status === 409 || err.status === 422;
        throw err;
      }
    },

    // Data lives on its own branch, so saving never redeploys a site built from the default branch.
    async ensureBranch({ repo, branch }) {
      if (await found(request(`/repos/${repo}/branches/${encodeURIComponent(branch)}`))) return;
      const { default_branch } = await request(`/repos/${repo}`);
      const head = await request(`/repos/${repo}/git/ref/heads/${encodeURIComponent(default_branch)}`);
      await request(`/repos/${repo}/git/refs`, {
        method: "POST",
        body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: head.object.sha }),
      });
    },
  };
}
