import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "@emulators/core";
import { Store } from "@emulators/core";
import { WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { githubPlugin, seedFromConfig } from "../index.js";

const base = "http://localhost:4000";

function createTestApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("test-token", { login: "octocat", id: 1, scopes: ["repo", "user", "admin:org"] });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [{ login: "octocat" }],
    repos: [{ owner: "octocat", name: "hello-world" }],
  });

  return app;
}

const auth = { Authorization: "Bearer test-token" };
const json = { ...auth, "Content-Type": "application/json" };

/** Issues are created through the API rather than seeded, so this test depends
 *  on nothing but what `main` already ships. */
async function openIssue(app: Hono, title: string): Promise<number> {
  const res = await app.request(`${base}/repos/octocat/hello-world/issues`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ title }),
  });
  expect(res.status).toBe(201);
  return (await res.json()).number;
}

describe("GET /repos/{owner}/{repo}/issues/comments", () => {
  let app: Hono;

  beforeEach(() => {
    app = createTestApp();
  });

  // The literal `comments` segment was being captured as `:issue_number` by
  // `/repos/:owner/:repo/issues/:issue_number`, which is registered in
  // issues.ts. Hono matches in registration order, so the repo-wide comment list
  // — an endpoint real GitHub serves — answered 404 for every repo.
  it("lists comments across the whole repo instead of 404ing", async () => {
    const first = await openIssue(app, "First");
    const second = await openIssue(app, "Second");
    for (const n of [first, second]) {
      const posted = await app.request(
        `${base}/repos/octocat/hello-world/issues/${n}/comments`,
        { method: "POST", headers: json, body: JSON.stringify({ body: `comment on ${n}` }) },
      );
      expect(posted.status).toBe(201);
    }

    const res = await app.request(`${base}/repos/octocat/hello-world/issues/comments`, {
      headers: auth,
    });
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(2);
    // Each comment must still say which issue it belongs to, since that is the
    // only way a caller can attribute them when reading the repo-wide list.
    const issueUrls = body.map((c: any) => c.issue_url).sort();
    expect(issueUrls[0]).toContain(`/issues/${first}`);
    expect(issueUrls[1]).toContain(`/issues/${second}`);
  });

  // The reorder must not shadow anything in the other direction: every route in
  // comments.ts requires a literal `comments` second segment, which no numeric
  // issue number can match.
  it("still resolves a single issue by number", async () => {
    const n = await openIssue(app, "First");
    const res = await app.request(`${base}/repos/octocat/hello-world/issues/${n}`, {
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).number).toBe(n);
  });

  it("still resolves a single comment by id", async () => {
    const n = await openIssue(app, "First");
    const posted = await app.request(`${base}/repos/octocat/hello-world/issues/${n}/comments`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ body: "hello" }),
    });
    const id = (await posted.json()).id;

    const res = await app.request(
      `${base}/repos/octocat/hello-world/issues/comments/${id}`,
      { headers: auth },
    );
    expect(res.status).toBe(200);
    expect((await res.json()).body).toBe("hello");
  });

  it("still lists comments for one issue", async () => {
    const n = await openIssue(app, "Second");
    await app.request(`${base}/repos/octocat/hello-world/issues/${n}/comments`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ body: "only on 2" }),
    });

    const res = await app.request(`${base}/repos/octocat/hello-world/issues/${n}/comments`, {
      headers: auth,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].body).toBe("only on 2");
  });
});
