// Drives the real page in headless Chrome against a fake GitHub. Skipped where Chrome is missing, except in CI.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const CHROME = [process.env.CHROME_PATH, "google-chrome", "chromium", "chromium-browser"]
  .find((bin) => bin && spawnSync(bin, ["--version"]).status === 0);
const skip = !CHROME && !process.env.CI ? "Chrome not found" : false;
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".woff2": "font/woff2" };

function fakeGitHub() {
  const gh = { down: JSON.parse(localStorage.getItem("test.down") ?? "false"), bad: 0, delay: {}, calls: [] };
  window.gh = gh;
  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  window.fetch = async (url, init = {}) => {
    const number = init.body ? JSON.parse(init.body).variables.number : Number(/issues\/(\d+)/.exec(url)?.[1] ?? 0);
    gh.calls.push(number);
    const fails = gh.down || gh.bad === number;
    if (gh.delay[number]) await new Promise((resolve) => setTimeout(resolve, gh.delay[number]));
    if (fails) throw new TypeError("offline");
    if (url.endsWith("/user")) return json({ login: "me" });
    if (!init.body) return json({ number, title: `Issue ${number}`, html_url: `https://github.com/o/r/issues/${number}` });
    const pr = {
      __typename: "PullRequest", number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, state: "OPEN",
      viewerLatestReview: { state: "CHANGES_REQUESTED" },
      latestOpinionatedReviews: { nodes: [{ state: "CHANGES_REQUESTED", viewerDidAuthor: true }] },
    };
    const issue = { __typename: "Issue", number, title: `Issue ${number}`, url: "https://github.com/o/r", state: "OPEN" };
    return json({ data: { repository: { pullRequest: pr, issueOrPullRequest: number >= 50 ? pr : issue } } });
  };
}

let server;
let origin;
let chrome;
let profile;
let socket;
let lastId = 0;
const pending = new Map();
const exceptions = [];

const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    pending.set(++lastId, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
    socket.send(JSON.stringify({ id: lastId, method, params, sessionId }));
  });

async function openPage() {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const call = (method, params) => send(method, params, sessionId);
  await call("Page.enable");
  await call("Runtime.enable");
  await call("Page.addScriptToEvaluateOnNewDocument", { source: `if (location.protocol === "http:") (${fakeGitHub})()` });
  const page = {
    call,
    async run(fn, ...args) {
      const res = await call("Runtime.evaluate", {
        expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true,
      });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description);
      return res.result.value;
    },
    // Polls until `fn` returns the expected value, then asserts it.
    async expect(fn, expected, ...args) {
      let value;
      for (let i = 0; i < 60; i++) {
        value = await page.run(fn, ...args);
        if (JSON.stringify(value) === JSON.stringify(expected)) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(value, expected);
    },
    async go(hash = "#standup") {
      await call("Page.navigate", { url: `${origin}/?${++lastId}${hash}` });
      await page.expect(() => document.readyState === "complete" && Boolean(document.querySelector("#today")?.textContent), true);
    },
    close: () => send("Target.closeTarget", { targetId }),
  };
  return page;
}

const stored = () => JSON.parse(localStorage.getItem("dsg.state.v1"));

async function withPage(state, run, { hash, down = false } = {}) {
  const page = await openPage();
  await page.go();
  await page.run((data, isDown) => {
    localStorage.clear();
    localStorage.setItem("dsg.token", "t");
    localStorage.setItem("dsg.lang", "en");
    localStorage.setItem("test.down", String(isDown));
    localStorage.setItem("dsg.state.v1", JSON.stringify(data));
  }, { groups: [{ id: "main", name: "", repos: ["o/r"], output: "" }], group: "main", sections: {}, tracker: [], ...state }, down);
  await page.go(hash);
  try {
    await run(page);
  } finally {
    await page.close();
  }
}

const row = (id, ref, over = {}) => ({ id, ref, repo: "o/r", title: ref && `Old ${ref}`, group: "main", ...over });
const task = (id, ref, over = {}) => row(id, ref, { stage: "inProgress", kind: "issue", state: "open", prs: [], ...over });
const click = (sel) => document.querySelector(sel).click();
const output = () => document.querySelector("#output").value;
const typeRef = (id, value) => {
  const input = document.querySelector(`[data-id="${id}"] .tape-input`);
  input.value = value;
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(new Event("change"));
};

before(async () => {
  if (skip) return;
  assert.ok(CHROME, "Chrome is required in CI");
  server = createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname.replace(/\/$/, "/index.html");
    try {
      const body = readFileSync(join(ROOT, path));
      res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "text/plain" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  profile = mkdtempSync(join(tmpdir(), "standup-test-"));
  chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const address = await new Promise((resolve, reject) => {
    let log = "";
    chrome.stderr.on("data", (chunk) => {
      log += chunk;
      const match = /ws:\/\/\S+/.exec(log);
      if (match) resolve(match[0]);
    });
    chrome.on("exit", () => reject(new Error(log)));
  });
  socket = new WebSocket(address);
  await new Promise((resolve) => (socket.onopen = resolve));
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method === "Runtime.exceptionThrown") {
      exceptions.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    }
  };
});

after(async () => {
  if (skip) return;
  const exited = new Promise((resolve) => chrome.on("exit", resolve));
  chrome.kill();
  await exited;
  socket.close();
  server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
});

test("two tabs keep each other's edits", { skip }, () =>
  withPage({}, async (a) => {
    const b = await openPage();
    await b.go();
    for (const [page, ref] of [[a, "11"], [b, "22"]]) {
      await page.run((value) => {
        document.querySelector('[data-section="upcoming"] [data-add]').click();
        const input = document.activeElement;
        input.value = value;
        input.dispatchEvent(new Event("input"));
        input.dispatchEvent(new Event("change"));
      }, ref);
    }
    for (const page of [a, b]) {
      await page.expect(() => [...document.querySelectorAll('[data-section="upcoming"] .tape-input')].map((i) => i.value), ["11", "22"]);
    }
    await b.run(() => document.querySelector('[data-section="upcoming"] .item .item-x button').click());
    await a.expect(() => [...document.querySelectorAll('[data-section="upcoming"] .tape-input')].map((i) => i.value), ["22"]);
    await b.close();
  }));

test("opening the tracker offline keeps what was saved and says so", { skip }, () =>
  withPage({ tracker: [task("a", "1")] }, async (page) => {
    await page.expect(() => document.querySelector(".tracker-bar .status")?.textContent, "Could not reach GitHub. Check your connection.");
    assert.deepEqual((await page.run(stored)).tracker.map((x) => [x.title, x.state]), [["Old 1", "open"]]);
  }, { hash: "#tracker", down: true }));

test("a Generate that loads nothing keeps the output", { skip }, () =>
  withPage({ groups: [{ id: "main", name: "", repos: ["o/r"], output: "mine" }], sections: { upcoming: [row("a", "1")] } }, async (page) => {
    await page.run(click, "#generate");
    await page.expect(() => document.querySelector("#banner").textContent, "No item could be loaded, so the output was left as it was.");
    assert.equal(await page.run(output), "mine");
  }, { down: true }));

test("items reported on an earlier day stay out until reported again", { skip }, () =>
  withPage({ sections: { completed: [row("a", "1", { reportedOn: "2026-01-01" })], upcoming: [row("b", "2")] } }, async (page) => {
    await page.run(click, "#generate");
    await page.expect(output, "### <ins>Upcoming</ins>\n- **GitHub Issue:** [2](https://github.com/o/r/issues/2) — Issue 2");
    await page.run(click, '[data-id="a"] .item-actions button');
    await page.run(click, "#generate");
    await page.expect(() => document.querySelector("#output").value.includes("Issue 1"), true);
  }));

test("an answer for a replaced number is ignored", { skip }, () =>
  withPage({ sections: { upcoming: [row("a", "")] } }, async (page) => {
    await page.run(() => {
      gh.bad = 5;
      gh.delay[5] = 200;
    });
    await page.run(typeRef, "a", "5");
    await page.run(typeRef, "a", "6");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await page.expect(() => document.querySelector('[data-id="a"] .item-title').textContent, "Issue 6");
  }));

test("PR review chips are fetched on load and when added from the tracker", { skip }, () =>
  withPage({ sections: { prs: [row("p", "50", { status: "Pending" })] }, tracker: [task("t", "51", { kind: "pr" })] }, async (page) => {
    const chips = () => [...document.querySelectorAll('[data-section="prs"] .mark')].map((x) => x.textContent);
    const both = ["PR: Changes Requested", "My review: Changes Requested"];
    await page.expect(chips, both);
    await page.run(click, '[data-id="t"] .item-actions button');
    await page.expect(chips, [...both, ...both]);
  }));

test("text typed in Add PR survives a redraw", { skip }, () =>
  withPage({ tracker: [task("a", "1")] }, async (page) => {
    await page.run(click, '[data-id="a"] .pr-foot button');
    await page.call("Input.insertText", { text: "51" });
    await page.run(() => window.dispatchEvent(new Event("hashchange")));
    await page.run(() => document.querySelector("#language").dispatchEvent(new Event("change")));
    await page.expect(() => document.querySelector(".pr-input")?.value, "51");
  }, { hash: "#tracker" }));

test("removed items can be brought back in place", { skip }, () =>
  withPage({ tracker: ["a", "b", "c"].map((id) => task(id, "", { title: id, stage: "done" })), trackerSort: "manual" }, async (page) => {
    const ids = () => [...document.querySelectorAll("#trackerView .item")].map((x) => x.dataset.id);
    await page.run(click, '[data-id="b"] .item-x button');
    await page.expect(ids, ["a", "c"]);
    await page.run(click, "#undoButton");
    await page.expect(ids, ["a", "b", "c"]);
    await page.run(click, '[data-stage="done"] .lane-tools button');
    await page.expect(ids, []);
    await page.run(click, "#undoButton");
    await page.expect(ids, ["a", "b", "c"]);
  }, { hash: "#tracker" }));

test("a backup adds what is missing and replaces nothing", { skip }, () =>
  withPage({ tracker: [task("a", "", { title: "here" })] }, async (page) => {
    const importFile = (text) => {
      const files = new DataTransfer();
      files.items.add(new File([text], "backup.json"));
      const input = document.querySelector("#backupFile");
      input.files = files.files;
      input.dispatchEvent(new Event("change"));
    };
    const status = () => document.querySelector("#backupStatus").textContent;
    await page.run(importFile, "{}");
    await page.expect(status, "That file is not a backup from this app.");
    const data = { groups: [{ id: "main", name: "", repos: [], output: "" }], rows: [], tracker: [task("a", "", { title: "old" }), task("b", "", { title: "lost" })] };
    await page.run(importFile, JSON.stringify({ app: "daily-standup-generator", data }));
    await page.expect(status, "Imported.");
    assert.deepEqual((await page.run(stored)).tracker.map((x) => x.title).sort(), ["here", "lost"]);
  }, { hash: "#tracker" }));

test("a failed save is announced", { skip }, () =>
  withPage({}, async (page) => {
    await page.run(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("full", "QuotaExceededError");
      };
      document.querySelector('[data-section="upcoming"] [data-add]').click();
    });
    await page.expect(() => document.querySelector("#storageAlert").hidden, false);
  }));

test("the date moves on when the tab stays open overnight", { skip }, () =>
  withPage({}, async (page) => {
    const today = await page.run(() => document.querySelector("#today").textContent);
    const next = await page.run(() => {
      const RealDate = Date;
      const shift = 86_400_000;
      window.Date = class extends RealDate {
        constructor(...args) {
          super(...(args.length ? args : [RealDate.now() + shift]));
        }
        static now() {
          return RealDate.now() + shift;
        }
      };
      document.dispatchEvent(new Event("visibilitychange"));
      return document.querySelector("#today").textContent;
    });
    assert.notEqual(next, today);
  }));

test("the content security policy blocks other hosts and allows the app", { skip }, () =>
  withPage({}, async (page) => {
    const blocked = await page.run(() => new Promise((resolve) => {
      document.addEventListener("securitypolicyviolation", (e) => resolve(e.effectiveDirective), { once: true });
      navigator.sendBeacon("https://example.com/");
    }));
    assert.equal(blocked, "connect-src");
  }));

test("a tracker refresh sends at most 6 requests at once and redraws the list once", { skip }, () =>
  withPage({}, async (page) => {
    await page.run((tasks) => {
      const data = JSON.parse(localStorage.getItem("dsg.state.v1")) ?? {};
      localStorage.setItem("dsg.state.v1", JSON.stringify({ ...data, tracker: tasks }));
    }, Array.from({ length: 20 }, (_, i) => task(`t${i}`, String(i + 1))));
    await page.go("#tracker");
    await page.expect(() => document.querySelectorAll("#trackerView .item-title").length
      && [...document.querySelectorAll("#trackerView .item-title")].every((x) => x.textContent.startsWith("Issue")), true);
    const result = await page.run(async () => {
      const real = window.fetch;
      let open = 0;
      let peak = 0;
      let sent = 0;
      window.fetch = async (...args) => {
        sent++;
        peak = Math.max(peak, ++open);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return real(...args).finally(() => open--);
      };
      let redraws = 0;
      const observer = new MutationObserver(() => redraws++);
      observer.observe(document.querySelector('[data-stage="inProgress"] .rows'), { childList: true });
      [...document.querySelectorAll(".tracker-bar button")].at(-1).click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { sent, peak, redraws };
    });
    assert.deepEqual(result, { sent: 20, peak: 6, redraws: 1 });
  }));

test("a PR can be added to a task, removed, and an issue number is refused", { skip }, () =>
  withPage({ tracker: [task("a", "1")] }, async (page) => {
    const add = async (number) => {
      await page.run(click, '[data-id="a"] .pr-foot button');
      await page.run((value) => {
        const input = document.querySelector(".pr-input");
        input.value = value;
        input.dispatchEvent(new Event("input"));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      }, number);
    };
    const titles = () => [...document.querySelectorAll('[data-id="a"] .pr-title')].map((x) => x.textContent);
    await page.expect(() => document.querySelector('[data-id="a"] .item-title').textContent, "Issue 1");
    await add("51");
    await page.expect(titles, ["PR 51"]);
    await add("2");
    await page.expect(() => document.querySelector('[data-id="a"] .pr-foot .status')?.textContent, "#2 is not a pull request.");
    await page.run(click, '[data-id="a"] .pr-row .icon-btn');
    await page.expect(titles, []);
    assert.deepEqual((await page.run(stored)).tracker[0].hiddenPrs, ["o/r#51"]);
  }, { hash: "#tracker" }));

test("items move through the stages and duplicates are flagged", { skip }, () =>
  withPage({ sections: { upcoming: [row("a", "1", { eta: "2026-12-20" }), row("b", "")] } }, async (page) => {
    await page.run(typeRef, "b", "1");
    await page.expect(() => document.querySelector('[data-id="b"]').classList.contains("is-error"), true);
    await page.run(click, '[data-id="a"] .item-actions button');
    await page.run(click, '[data-id="a"] .item-actions button');
    const { sections } = await page.run(stored);
    assert.deepEqual(sections.completed.map((r) => [r.id, r.etaTo]), [["a", "2026-12-20"]]);
  }));

test("deleting a group removes its items and token, and leaves the others", { skip }, () =>
  withPage({
    groups: ["main", "g2"].map((id) => ({ id, name: id, repos: ["o/r"], output: "" })),
    group: "g2",
    tracker: [task("a", "", { title: "keep" }), task("b", "", { title: "drop", group: "g2" })],
  }, async (page) => {
    await page.run(() => {
      localStorage.setItem("dsg.token.g2", "secret");
      window.confirm = () => true;
      document.querySelector("#deleteGroup").click();
    });
    const state = await page.run(stored);
    assert.deepEqual([state.groups.map((g) => g.id), state.group, state.tracker.map((x) => x.id)], [["main"], "main", ["a"]]);
    assert.equal(await page.run(() => localStorage.getItem("dsg.token.g2")), null);
  }));

test("the page raised no errors", { skip }, () => assert.deepEqual(exceptions, []));
