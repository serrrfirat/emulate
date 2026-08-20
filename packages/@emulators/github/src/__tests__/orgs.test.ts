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

describe("GitHub — list an org's repositories", () => {
  // `GET /orgs/{org}/repos` is the documented, canonical way to enumerate an org's
  // repositories, but only the POST (create) half of the path existed, so the listing
  // call 404'd. Callers had to discover repos through `/search/repositories?q=org:...`
  // instead — which meant a client using the real API correctly did WORSE than one
  // that guessed a search query.
  it("returns the org's repos, where it used to 404", async () => {
    const { app } = seedWorld({
      repos: [
        { owner: "acme", name: "rovr-platform", auto_init: true },
        { owner: "acme", name: "rovr-firmware", auto_init: true },
      ],
    });
    const res = await app.request("/orgs/acme/repos", { headers: auth });
    expect(res.status).toBe(200);
    const names = ((await res.json()) as Array<{ name: string }>).map((r) => r.name).sort();
    expect(names).toEqual(["rovr-firmware", "rovr-platform"]);
  });

  it("404s for an org that does not exist", async () => {
    const { app } = seedWorld({});
    const res = await app.request("/orgs/nope/repos", { headers: auth });
    expect(res.status).toBe(404);
  });

  it("honours the type filter", async () => {
    const { app } = seedWorld({
      repos: [
        { owner: "acme", name: "public-one", auto_init: true, private: false },
        { owner: "acme", name: "private-one", auto_init: true, private: true },
      ],
    });
    const pub = await app.request("/orgs/acme/repos?type=public", { headers: auth });
    const names = ((await pub.json()) as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual(["public-one"]);
  });

  it("rejects an invalid type with 422, like the real API", async () => {
    const { app } = seedWorld({});
    const res = await app.request("/orgs/acme/repos?type=bogus", { headers: auth });
    expect(res.status).toBe(422);
  });

  it("sorts by full_name ascending on request", async () => {
    const { app } = seedWorld({
      repos: [
        { owner: "acme", name: "zulu", auto_init: true },
        { owner: "acme", name: "alpha", auto_init: true },
      ],
    });
    const res = await app.request("/orgs/acme/repos?sort=full_name", { headers: auth });
    const names = ((await res.json()) as Array<{ name: string }>).map((r) => r.name);
    expect(names).toEqual(["acme/alpha", "acme/zulu"].map((f) => f.split("/")[1]));
  });

  it("paginates and reports the total in the Link header", async () => {
    const { app } = seedWorld({
      repos: ["a", "b", "c"].map((n) => ({ owner: "acme", name: n, auto_init: true })),
    });
    const res = await app.request("/orgs/acme/repos?per_page=2&page=1", { headers: auth });
    expect(((await res.json()) as unknown[]).length).toBe(2);
    expect(res.headers.get("Link") ?? "").toContain('rel="next"');
  });
});
