import { describe, it, expect } from "vitest";
import { Hono, Store, WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { githubPlugin, seedFromConfig, getGitHubStore } from "../index.js";

const base = "http://localhost:4000";

/** A workspace with an org, people, and a repo — the shape a populated world needs. */
function seedWorld(extra: Parameters<typeof seedFromConfig>[2]) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("test-token", { login: "alice", id: 1, scopes: ["repo", "user", "admin:org", "read:org"] });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [{ login: "alice" }, { login: "bob" }, { login: "carol" }],
    orgs: [{ login: "acme" }],
    repos: [{ owner: "acme", name: "rovr-platform", auto_init: true }],
    ...extra,
  });
  return { app, store, gh: getGitHubStore(store) };
}

const auth = { Authorization: "Bearer test-token" };

describe("GitHub seed — org membership via teams", () => {
  it("an org with no teams reports no members (the gap this closes)", async () => {
    const { app } = seedWorld({});
    const res = await app.request("/orgs/acme/members", { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("seeded team members surface as org members, maintainers as admins", async () => {
    const { app } = seedWorld({
      teams: [
        {
          org: "acme",
          name: "Engineering",
          members: ["bob", { login: "alice", role: "maintainer" }],
        },
      ],
    });

    const all = (await (await app.request("/orgs/acme/members", { headers: auth })).json()) as Array<{
      login: string;
    }>;
    expect(all.map((u) => u.login).sort()).toEqual(["alice", "bob"]);

    // `role` filtering must reflect maintainer -> admin, which is how
    // listOrgMembersDeduped derives org role.
    const admins = (await (await app.request("/orgs/acme/members?role=admin", { headers: auth })).json()) as Array<{
      login: string;
    }>;
    expect(admins.map((u) => u.login)).toEqual(["alice"]);

    const members = (await (await app.request("/orgs/acme/members?role=member", { headers: auth })).json()) as Array<{
      login: string;
    }>;
    expect(members.map((u) => u.login)).toEqual(["bob"]);
  });

  it("membership is queryable per user and the team is listable", async () => {
    const { app } = seedWorld({
      teams: [{ org: "acme", name: "Engineering", slug: "eng", members: ["bob"] }],
    });

    expect((await app.request("/orgs/acme/members/bob", { headers: auth })).status).toBe(204);
    expect((await app.request("/orgs/acme/members/carol", { headers: auth })).status).toBe(404);

    const teams = (await (await app.request("/orgs/acme/teams", { headers: auth })).json()) as Array<{
      slug: string;
    }>;
    expect(teams.map((t) => t.slug)).toContain("eng");
  });

  it("derives a slug and keeps member/repo counts consistent", () => {
    const { gh } = seedWorld({
      teams: [
        {
          org: "acme",
          name: "Platform & Infra",
          members: ["alice", "bob"],
          repos: ["rovr-platform"],
        },
      ],
    });
    const team = gh.teams.all()[0];
    expect(team.slug).toBe("platform-infra");
    expect(team.members_count).toBe(2);
    expect(team.repos_count).toBe(1);
  });

  it("throws when two teams would collide on the same slug", () => {
    expect(() =>
      seedWorld({
        teams: [
          { org: "acme", name: "Engineering", members: ["bob"] },
          { org: "acme", name: "engineering", members: ["alice"] },
        ],
      }),
    ).toThrow(/collides on slug "engineering"/);
  });

  it("throws on unknown org, user or repo rather than silently skipping", () => {
    expect(() => seedWorld({ teams: [{ org: "nope", name: "T" }] })).toThrow(/unknown org "nope"/);
    expect(() => seedWorld({ teams: [{ org: "acme", name: "T", members: ["nobody-xyz"] }] })).toThrow(
      /unknown user "nobody-xyz"/,
    );
    expect(() => seedWorld({ teams: [{ org: "acme", name: "T", repos: ["missing"] }] })).toThrow(
      /unknown repo "acme\/missing"/,
    );
  });
});

describe("GitHub seed — collaborators", () => {
  it("grants repo-level access with the requested permission", async () => {
    const { app } = seedWorld({
      collaborators: [{ owner: "acme", repo: "rovr-platform", login: "carol", permission: "admin" }],
    });
    const res = await app.request("/repos/acme/rovr-platform/collaborators", { headers: auth });
    expect(res.status).toBe(200);
    const logins = ((await res.json()) as Array<{ login: string }>).map((u) => u.login);
    expect(logins).toContain("carol");
  });

  it("defaults to push and is idempotent across repeated seeds", () => {
    const { gh } = seedWorld({
      collaborators: [
        { owner: "acme", repo: "rovr-platform", login: "bob" },
        { owner: "acme", repo: "rovr-platform", login: "bob" },
      ],
    });
    const rows = gh.collaborators.all().filter((c) => c.permission === "push");
    expect(rows).toHaveLength(1);
  });

  it("seeded permissions surface through the permission endpoint", async () => {
    const { app } = seedWorld({
      collaborators: [{ owner: "acme", repo: "rovr-platform", login: "carol", permission: "maintain" }],
    });
    const res = await app.request("/repos/acme/rovr-platform/collaborators/carol/permission", { headers: auth });
    expect(res.status).toBe(200);
    const permissionBody = (await res.json()) as { permission: string }; // GET .../permission API contract
    expect(permissionBody.permission).toBe("maintain");
  });

  it("re-seeding a collaborator reconciles a changed permission", async () => {
    const { app } = seedWorld({
      collaborators: [
        { owner: "acme", repo: "rovr-platform", login: "carol", permission: "admin" },
        { owner: "acme", repo: "rovr-platform", login: "carol", permission: "pull" },
      ],
    });
    const res = await app.request("/repos/acme/rovr-platform/collaborators/carol/permission", { headers: auth });
    expect(res.status).toBe(200);
    const permissionBody = (await res.json()) as { permission: string }; // GET .../permission API contract
    expect(permissionBody.permission).toBe("pull");
  });

  it("throws on an unknown repo or user rather than dropping the grant", () => {
    expect(() => seedWorld({ collaborators: [{ owner: "acme", repo: "nope", login: "carol" }] })).toThrow(
      /unknown repo "acme\/nope"/,
    );
    expect(() => seedWorld({ collaborators: [{ owner: "acme", repo: "rovr-platform", login: "nobody-xyz" }] })).toThrow(
      /unknown user "nobody-xyz"/,
    );
  });
});

describe("GitHub seed — issue backlog", () => {
  it("seeds issues readable through the REST API with labels and assignees", async () => {
    const { app } = seedWorld({
      issues: [
        {
          owner: "acme",
          repo: "rovr-platform",
          title: "SSO integration blocks the BigCo deal",
          body: "Blocking renewal.",
          user: "alice",
          assignees: ["bob"],
          labels: ["p0", "sso"],
        },
        { owner: "acme", repo: "rovr-platform", title: "Dashboard redesign", state: "closed" },
      ],
    });

    const res = await app.request("/repos/acme/rovr-platform/issues?state=all", { headers: auth });
    expect(res.status).toBe(200);
    const issues = (await res.json()) as Array<{
      title: string;
      state: string;
      user: { login: string };
      assignees: Array<{ login: string }>;
      labels: Array<{ name: string }>;
    }>;
    expect(issues).toHaveLength(2);

    const sso = issues.find((i) => i.title.includes("SSO"))!;
    expect(sso.user.login).toBe("alice");
    expect(sso.assignees.map((a: { login: string }) => a.login)).toEqual(["bob"]);
    expect(sso.labels.map((l: { name: string }) => l.name).sort()).toEqual(["p0", "sso"]);
    expect(sso.state).toBe("open");
  });

  it("allocates issue numbers the way the REST route does", async () => {
    const { app } = seedWorld({
      issues: [
        { owner: "acme", repo: "rovr-platform", title: "first" },
        { owner: "acme", repo: "rovr-platform", title: "second" },
      ],
    });
    const issues = (await (
      await app.request("/repos/acme/rovr-platform/issues?state=all", { headers: auth })
    ).json()) as Array<{ number: number }>;
    expect(issues.map((i) => i.number).sort()).toEqual([1, 2]);

    // A subsequently *filed* issue must continue the sequence, not collide.
    const created = await app.request("/repos/acme/rovr-platform/issues", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ title: "third" }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { number: number }; // POST /issues API contract
    expect(createdBody.number).toBe(3);
  });

  it("maintains open_issues_count and the opened timeline event, like a filed issue", async () => {
    const { app, gh } = seedWorld({
      issues: [
        { owner: "acme", repo: "rovr-platform", title: "open one" },
        { owner: "acme", repo: "rovr-platform", title: "open two" },
        { owner: "acme", repo: "rovr-platform", title: "done", state: "closed" },
      ],
    });

    const repo = (await (await app.request("/repos/acme/rovr-platform", { headers: auth })).json()) as {
      open_issues_count: number;
    };
    expect(repo.open_issues_count).toBe(2);

    // Closed issues carry a reason and a closed_at, as the API reports them.
    const closed = gh.issues.all().find((i) => i.state === "closed")!;
    expect(closed.state_reason).toBe("completed");
    expect(closed.closed_at).not.toBeNull();

    // Every seeded issue has an `opened` event so its timeline isn't empty.
    expect(gh.issueEvents.all().filter((e) => e.event === "opened")).toHaveLength(3);
  });

  it("throws on an unknown repo or assignee rather than dropping the issue", () => {
    expect(() => seedWorld({ issues: [{ owner: "acme", repo: "nope", title: "x" }] })).toThrow(
      /unknown repo "acme\/nope"/,
    );
    expect(() =>
      seedWorld({
        issues: [{ owner: "acme", repo: "rovr-platform", title: "x", assignees: ["nobody-xyz"] }],
      }),
    ).toThrow(/unknown user "nobody-xyz"/);
  });

  it("defaults the author to the first seeded user, not a placeholder account", async () => {
    const { app } = seedWorld({
      issues: [{ owner: "acme", repo: "rovr-platform", title: "unattributed" }],
    });
    const issues = (await (
      await app.request("/repos/acme/rovr-platform/issues?state=all", { headers: auth })
    ).json()) as Array<{ user: { login: string } }>;
    expect(issues[0].user.login).toBe("alice");
  });

  it("gives closed issues the same timeline and timestamps as a filed-then-closed one", async () => {
    const { gh } = seedWorld({
      issues: [{ owner: "acme", repo: "rovr-platform", title: "done", state: "closed", user: "bob" }],
    });
    const events = gh.issueEvents
      .all()
      .map((e) => e.event)
      .sort();
    expect(events).toEqual(["closed", "opened"]);
    const closed = gh.issues.all().find((i) => i.state === "closed")!;
    // closed_at is the seed instant — never before created_at, as with runtime closes.
    expect(closed.closed_at).toBe(closed.created_at);
    expect(closed.closed_by_id).toBe(closed.user_id);
  });

  it("throws on an empty title, like the REST route", () => {
    expect(() => seedWorld({ issues: [{ owner: "acme", repo: "rovr-platform", title: "   " }] })).toThrow(
      /empty title/,
    );
  });

  it("throws on invalid states, state_reasons, team fields and permissions", () => {
    expect(() =>
      seedWorld({ issues: [{ owner: "acme", repo: "rovr-platform", title: "x", state: "merged" as any }] }),
    ).toThrow(/invalid state "merged"/);
    expect(() =>
      seedWorld({ issues: [{ owner: "acme", repo: "rovr-platform", title: "x", state_reason: "completed" }] }),
    ).toThrow(/state_reason on an open issue/);
    expect(() => seedWorld({ teams: [{ org: "acme", name: "   " }] })).toThrow(/empty name/);
    expect(() => seedWorld({ teams: [{ org: "acme", name: "T", privacy: "open" as any }] })).toThrow(/invalid privacy/);
    expect(() =>
      seedWorld({ teams: [{ org: "acme", name: "T", members: [{ login: "bob", role: "owner" as any }] }] }),
    ).toThrow(/invalid role "owner"/);
    expect(() =>
      seedWorld({
        collaborators: [{ owner: "acme", repo: "rovr-platform", login: "bob", permission: "owner" as any }],
      }),
    ).toThrow(/invalid permission "owner"/);
  });

  it("falls back to the 'team' slug for un-slugable names and trims team names", () => {
    const { gh } = seedWorld({ teams: [{ org: "acme", name: "  !!!  ", members: ["bob"] }] });
    const team = gh.teams.all()[0];
    expect(team.slug).toBe("team");
    expect(team.name).toBe("!!!");
  });

  it("throws when an issue has no user and no real users are seeded", () => {
    const store = new Store();
    const webhooks = new WebhookDispatcher();
    const app = new Hono();
    githubPlugin.register!(app as any, store, webhooks, base);
    githubPlugin.seed?.(store, base);
    expect(() =>
      seedFromConfig(store, base, {
        orgs: [{ login: "acme" }],
        repos: [{ owner: "acme", name: "rovr-platform" }],
        issues: [{ owner: "acme", repo: "rovr-platform", title: "orphan" }],
      }),
    ).toThrow(/no seeded users to default to/);
  });

  it("re-seeding appends new issues without disturbing existing numbers", async () => {
    const { app, store } = seedWorld({
      issues: [{ owner: "acme", repo: "rovr-platform", title: "first" }],
    });
    seedFromConfig(store, base, {
      issues: [{ owner: "acme", repo: "rovr-platform", title: "second" }],
    });
    const issues = (await (
      await app.request("/repos/acme/rovr-platform/issues?state=all", { headers: auth })
    ).json()) as Array<{ number: number }>;
    expect(issues.map((i) => i.number).sort()).toEqual([1, 2]);
  });

  it("closing an issue through the API keeps the shared factories honest", async () => {
    const { app, gh } = seedWorld({
      collaborators: [{ owner: "acme", repo: "rovr-platform", login: "alice", permission: "admin" }],
      issues: [{ owner: "acme", repo: "rovr-platform", title: "close me", user: "alice" }],
    });

    const res = await app.request("/repos/acme/rovr-platform/issues/1", {
      method: "PATCH",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ state: "closed" }),
    });
    expect(res.status).toBe(200);

    const issue = gh.issues.all().find((i) => i.number === 1)!;
    expect(issue.state).toBe("closed");
    expect(issue.closed_at).not.toBeNull();
    expect(issue.closed_by_id).toBe(issue.user_id);
    expect(
      gh.issueEvents
        .all()
        .filter((e) => e.issue_number === 1)
        .map((e) => e.event)
        .sort(),
    ).toEqual(["closed", "opened"]);
    const repo = gh.repos.get(issue.repo_id)!;
    expect(repo.open_issues_count).toBe(0);
  });
});
