import { createHmac } from "crypto";
import type { Hono } from "@emulators/core";
import type { ServicePlugin, Store, WebhookDispatcher, TokenMap, AppEnv, RouteContext } from "@emulators/core";
import { getGitHubStore } from "./store.js";
import type { GitHubStore } from "./store.js";
import type { GitHubAppInstallation } from "./entities.js";
import {
  adjustRepoOpenIssues,
  generateNodeId,
  generateSha,
  getNextIssueNumber,
  getOrCreateLabel,
  insertIssueEvent,
  insertIssueRow,
} from "./helpers.js";
import { usersRoutes } from "./routes/users.js";
import { reposRoutes } from "./routes/repos.js";
import { issuesRoutes } from "./routes/issues.js";
import { pullsRoutes } from "./routes/pulls.js";
import { commentsRoutes } from "./routes/comments.js";
import { reviewsRoutes } from "./routes/reviews.js";
import { labelsAndMilestonesRoutes } from "./routes/labels.js";
import { branchesAndGitRoutes } from "./routes/branches.js";
import { orgsAndTeamsRoutes } from "./routes/orgs.js";
import { releasesRoutes } from "./routes/releases.js";
import { webhooksRoutes } from "./routes/webhooks.js";
import { searchRoutes } from "./routes/search.js";
import { actionsRoutes } from "./routes/actions.js";
import { checksRoutes } from "./routes/checks.js";
import { rateLimitRoutes } from "./routes/rate-limit.js";
import { metaRoutes } from "./routes/meta.js";
import { oauthRoutes } from "./routes/oauth.js";
import { appsRoutes } from "./routes/apps.js";
import { contentsRoutes } from "./routes/contents.js";
import { graphqlRoutes } from "./routes/graphql.js";
import { statusesRoutes } from "./routes/statuses.js";

export { getGitHubStore, type GitHubStore } from "./store.js";
export * from "./entities.js";

export interface GitHubSeedConfig {
  port?: number;
  users?: Array<{
    login: string;
    name?: string;
    email?: string;
    bio?: string;
    company?: string;
    location?: string;
    blog?: string;
    twitter_username?: string;
    site_admin?: boolean;
  }>;
  orgs?: Array<{
    login: string;
    name?: string;
    description?: string;
    email?: string;
  }>;
  tokens?: Record<string, { login: string; scopes?: string[] }>;
  repos?: Array<{
    owner: string;
    name: string;
    description?: string;
    private?: boolean;
    language?: string;
    topics?: string[];
    default_branch?: string;
    auto_init?: boolean;
  }>;
  workflows?: Array<{
    id?: number;
    owner: string;
    repo: string;
    name: string;
    path: string;
    state?: "active" | "disabled_manually" | "disabled_inactivity";
    badge_url?: string;
  }>;
  workflow_runs?: Array<{
    id?: number;
    owner: string;
    repo: string;
    workflow_id: number;
    name?: string;
    head_branch?: string;
    head_sha?: string;
    run_number?: number;
    event?: string;
    status?: "queued" | "in_progress" | "completed";
    conclusion?: "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required";
    actor?: string;
    run_attempt?: number;
    run_started_at?: string;
    logs?: string;
  }>;
  jobs?: Array<{
    id?: number;
    owner: string;
    repo: string;
    run_id: number;
    name: string;
    status?: "queued" | "in_progress" | "completed";
    conclusion?: "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required";
    started_at?: string;
    completed_at?: string;
    runner_id?: number;
    runner_name?: string;
    logs?: string;
  }>;
  artifacts?: Array<{
    id?: number;
    owner: string;
    repo: string;
    run_id: number;
    name: string;
    size_in_bytes?: number;
    expired?: boolean;
    expires_at?: string;
  }>;
  oauth_apps?: Array<{
    client_id: string;
    client_secret: string;
    name: string;
    redirect_uris: string[];
  }>;
  apps?: Array<{
    app_id: number;
    slug: string;
    name: string;
    private_key: string;
    permissions?: Record<string, string>;
    events?: string[];
    webhook_url?: string;
    webhook_secret?: string;
    description?: string;
    installations?: Array<{
      installation_id: number;
      account: string;
      repository_selection?: "all" | "selected";
      repositories?: string[];
      permissions?: Record<string, string>;
      events?: string[];
    }>;
  }>;
  /**
   * Org teams. **This is also how org membership is seeded**, because
   * `GET /orgs/:org/members` derives its answer from team membership
   * (`listOrgMembersDeduped`) rather than from a standalone member list — a
   * `maintainer` surfaces as org role `admin`, a `member` as `member`.
   *
   * Without this an org can be seeded with users and still report **zero
   * members**, which makes any access-review or offboarding scenario
   * inexpressible.
   */
  teams?: Array<{
    org: string;
    name: string;
    slug?: string;
    description?: string;
    privacy?: "closed" | "secret";
    permission?: string;
    /** Logins, or `{ login, role }` to make someone a maintainer (org admin). */
    members?: Array<string | { login: string; role?: "member" | "maintainer" }>;
    /** Repo names granted to the team, `owner/name` or bare `name`. */
    repos?: string[];
  }>;
  /** Repo-level access grants, separate from org membership. */
  collaborators?: Array<{
    owner: string;
    repo: string;
    login: string;
    permission?: "pull" | "triage" | "push" | "maintain" | "admin";
  }>;
  /**
   * Issue backlog. Numbers are allocated exactly as the REST route does, and
   * `repo.open_issues_count` and the `opened` timeline event are maintained, so
   * a seeded issue is indistinguishable from one filed through the API.
   */
  issues?: Array<{
    owner: string;
    repo: string;
    title: string;
    body?: string;
    /**
     * Author login. Defaults to the first seeded real user — deliberately not
     * the repo owner, since an org-owned repo's owner is an org, not a user,
     * and never the built-in `ghost`/`admin` placeholder accounts.
     */
    user?: string;
    state?: "open" | "closed";
    state_reason?: "completed" | "not_planned" | "reopened";
    assignees?: string[];
    /** Label names; created on the repo if absent. */
    labels?: string[];
    locked?: boolean;
    /**
     * Issues are append-only across re-seeds: numbers come from the shared
     * allocator, so re-running a config with new issues adds them without
     * disturbing existing ones.
     */
  }>;
}

function seedDefaults(store: Store, baseUrl: string): void {
  const gh = getGitHubStore(store);

  const ghost = gh.users.insert({
    login: "ghost",
    node_id: "",
    avatar_url: `${baseUrl}/avatars/u/ghost`,
    gravatar_id: "",
    type: "User",
    site_admin: false,
    name: "Ghost",
    company: null,
    blog: "",
    location: null,
    email: null,
    hireable: null,
    bio: null,
    twitter_username: null,
    public_repos: 0,
    public_gists: 0,
    followers: 0,
    following: 0,
  });
  gh.users.update(ghost.id, { node_id: generateNodeId("User", ghost.id) });

  const admin = gh.users.insert({
    login: "admin",
    node_id: "",
    avatar_url: `${baseUrl}/avatars/u/admin`,
    gravatar_id: "",
    type: "User",
    site_admin: true,
    name: "Admin",
    company: null,
    blog: "",
    location: null,
    email: "admin@localhost",
    hireable: null,
    bio: "Default admin user",
    twitter_username: null,
    public_repos: 0,
    public_gists: 0,
    followers: 0,
    following: 0,
  });
  gh.users.update(admin.id, { node_id: generateNodeId("User", admin.id) });
}

export function seedFromConfig(store: Store, baseUrl: string, config: GitHubSeedConfig): void {
  const gh = getGitHubStore(store);

  if (config.users) {
    for (const u of config.users) {
      const existing = gh.users.findOneBy("login", u.login);
      if (existing) continue;
      const user = gh.users.insert({
        login: u.login,
        node_id: "",
        avatar_url: `${baseUrl}/avatars/u/${u.login}`,
        gravatar_id: "",
        type: "User",
        site_admin: u.site_admin ?? false,
        name: u.name ?? null,
        company: u.company ?? null,
        blog: u.blog ?? "",
        location: u.location ?? null,
        email: u.email ?? null,
        hireable: null,
        bio: u.bio ?? null,
        twitter_username: u.twitter_username ?? null,
        public_repos: 0,
        public_gists: 0,
        followers: 0,
        following: 0,
      });
      gh.users.update(user.id, { node_id: generateNodeId("User", user.id) });
    }
  }

  if (config.orgs) {
    for (const o of config.orgs) {
      const existing = gh.orgs.findOneBy("login", o.login);
      if (existing) continue;
      const org = gh.orgs.insert({
        login: o.login,
        node_id: "",
        description: o.description ?? null,
        name: o.name ?? null,
        company: null,
        blog: "",
        location: null,
        email: o.email ?? null,
        twitter_username: null,
        is_verified: false,
        has_organization_projects: true,
        has_repository_projects: true,
        public_repos: 0,
        public_gists: 0,
        followers: 0,
        following: 0,
        members_can_create_repositories: true,
        default_repository_permission: "read",
        billing_email: null,
      });
      gh.orgs.update(org.id, { node_id: generateNodeId("Org", org.id) });
    }
  }

  if (config.repos) {
    for (const r of config.repos) {
      const ownerUser = gh.users.findOneBy("login", r.owner);
      const owner = ownerUser ?? gh.orgs.findOneBy("login", r.owner);
      if (!owner) continue;

      const fullName = `${r.owner}/${r.name}`;
      const existing = gh.repos.findOneBy("full_name", fullName);
      if (existing) continue;

      const ownerType = ownerUser ? "User" : "Organization";
      const defaultBranch = r.default_branch ?? "main";

      const repo = gh.repos.insert({
        node_id: "",
        name: r.name,
        full_name: fullName,
        owner_id: owner.id,
        owner_type: ownerType,
        private: r.private ?? false,
        description: r.description ?? null,
        fork: false,
        forked_from_id: null,
        homepage: null,
        language: r.language ?? null,
        languages: r.language ? { [r.language]: 10000 } : {},
        forks_count: 0,
        stargazers_count: 0,
        watchers_count: 0,
        size: 0,
        default_branch: defaultBranch,
        open_issues_count: 0,
        topics: r.topics ?? [],
        has_issues: true,
        has_projects: true,
        has_wiki: true,
        has_pages: false,
        has_downloads: true,
        has_discussions: false,
        archived: false,
        disabled: false,
        visibility: r.private ? "private" : "public",
        pushed_at: null,
        allow_rebase_merge: true,
        allow_squash_merge: true,
        allow_merge_commit: true,
        allow_auto_merge: false,
        delete_branch_on_merge: false,
        allow_forking: true,
        is_template: false,
        license: null,
      });
      gh.repos.update(repo.id, { node_id: generateNodeId("Repository", repo.id) });

      if (r.auto_init !== false) {
        const sha = generateSha();
        const treeSha = generateSha();
        const readmeContent = `# ${r.name}\n`;
        const readmeBlob = gh.blobs.insert({
          repo_id: repo.id,
          sha: generateSha(),
          node_id: "",
          content: readmeContent,
          encoding: "utf-8",
          size: Buffer.byteLength(readmeContent, "utf8"),
        });
        gh.blobs.update(readmeBlob.id, { node_id: generateNodeId("Blob", readmeBlob.id) });

        const commit = gh.commits.insert({
          repo_id: repo.id,
          sha,
          node_id: "",
          message: "Initial commit",
          author_name: r.owner,
          author_email: `${r.owner}@localhost`,
          author_date: repo.created_at,
          committer_name: r.owner,
          committer_email: `${r.owner}@localhost`,
          committer_date: repo.created_at,
          tree_sha: treeSha,
          parent_shas: [],
          user_id: owner.id,
        });
        gh.commits.update(commit.id, { node_id: generateNodeId("Commit", commit.id) });

        const tree = gh.trees.insert({
          repo_id: repo.id,
          sha: treeSha,
          node_id: "",
          tree: [
            {
              path: "README.md",
              mode: "100644",
              type: "blob",
              sha: readmeBlob.sha,
              size: readmeBlob.size,
            },
          ],
          truncated: false,
        });
        gh.trees.update(tree.id, { node_id: generateNodeId("Tree", tree.id) });

        gh.branches.insert({
          repo_id: repo.id,
          name: defaultBranch,
          sha,
          protected: false,
        });

        const refRow = gh.refs.insert({
          repo_id: repo.id,
          ref: `refs/heads/${defaultBranch}`,
          sha,
          node_id: "",
        });
        gh.refs.update(refRow.id, { node_id: generateNodeId("Ref", refRow.id) });

        gh.repos.update(repo.id, { pushed_at: repo.created_at, size: 1 });
      }

      if (ownerType === "User") {
        const user = gh.users.findOneBy("login", r.owner);
        if (user && !r.private) {
          gh.users.update(user.id, { public_repos: user.public_repos + 1 });
        }
      } else {
        const org = gh.orgs.findOneBy("login", r.owner);
        if (org && !r.private) {
          gh.orgs.update(org.id, { public_repos: org.public_repos + 1 });
        }
      }
    }
  }

  if (config.workflows) {
    for (const workflow of config.workflows) {
      const repo = gh.repos.findOneBy("full_name", `${workflow.owner}/${workflow.repo}`);
      if (!repo) continue;
      const existing = workflow.id
        ? gh.workflows.get(workflow.id)
        : gh.workflows.findBy("repo_id", repo.id).find((candidate) => candidate.path === workflow.path);
      if (existing) continue;
      const row = gh.workflows.insert({
        id: workflow.id,
        node_id: "",
        repo_id: repo.id,
        name: workflow.name,
        path: workflow.path,
        state: workflow.state ?? "active",
        badge_url:
          workflow.badge_url ??
          `${baseUrl}/${repo.full_name}/actions/workflows/${encodeURIComponent(workflow.path)}/badge.svg`,
      });
      gh.workflows.update(row.id, { node_id: generateNodeId("Workflow", row.id) });
    }
  }

  if (config.workflow_runs) {
    for (const seeded of config.workflow_runs) {
      const repo = gh.repos.findOneBy("full_name", `${seeded.owner}/${seeded.repo}`);
      const workflow = gh.workflows.get(seeded.workflow_id);
      const actor = gh.users.findOneBy("login", seeded.actor ?? seeded.owner);
      if (!repo || !workflow || workflow.repo_id !== repo.id || !actor) continue;
      if (seeded.id && gh.workflowRuns.get(seeded.id)) continue;
      const branchName = seeded.head_branch ?? repo.default_branch;
      const branch = gh.branches.findBy("repo_id", repo.id).find((candidate) => candidate.name === branchName);
      const now = seeded.run_started_at ?? new Date().toISOString();
      const status = seeded.status ?? "completed";
      const row = gh.workflowRuns.insert({
        id: seeded.id,
        node_id: "",
        repo_id: repo.id,
        workflow_id: workflow.id,
        name: seeded.name ?? workflow.name,
        head_branch: branchName,
        head_sha: seeded.head_sha ?? branch?.sha ?? generateSha(),
        run_number:
          seeded.run_number ??
          gh.workflowRuns
            .findBy("workflow_id", workflow.id)
            .filter((candidate) => candidate.repo_id === repo.id)
            .reduce((max, candidate) => Math.max(max, candidate.run_number), 0) + 1,
        event: seeded.event ?? "push",
        status,
        conclusion: status === "completed" ? (seeded.conclusion ?? "success") : null,
        actor_id: actor.id,
        run_attempt: seeded.run_attempt ?? 1,
        run_started_at: now,
        logs: seeded.logs ?? null,
      });
      gh.workflowRuns.update(row.id, { node_id: generateNodeId("WorkflowRun", row.id) });
    }
  }

  if (config.jobs) {
    for (const seeded of config.jobs) {
      const repo = gh.repos.findOneBy("full_name", `${seeded.owner}/${seeded.repo}`);
      const run = gh.workflowRuns.get(seeded.run_id);
      if (!repo || !run || run.repo_id !== repo.id) continue;
      if (seeded.id && gh.jobs.get(seeded.id)) continue;
      const status = seeded.status ?? "completed";
      const row = gh.jobs.insert({
        id: seeded.id,
        node_id: "",
        repo_id: repo.id,
        run_id: run.id,
        name: seeded.name,
        status,
        conclusion: status === "completed" ? (seeded.conclusion ?? "success") : null,
        started_at: seeded.started_at ?? run.run_started_at,
        completed_at: status === "completed" ? (seeded.completed_at ?? run.updated_at) : null,
        runner_id: seeded.runner_id ?? 1,
        runner_name: seeded.runner_name ?? "Hosted Agent",
        logs: seeded.logs ?? null,
        steps: [],
      });
      gh.jobs.update(row.id, { node_id: generateNodeId("Job", row.id) });
    }
  }

  if (config.artifacts) {
    for (const seeded of config.artifacts) {
      const repo = gh.repos.findOneBy("full_name", `${seeded.owner}/${seeded.repo}`);
      const run = gh.workflowRuns.get(seeded.run_id);
      if (!repo || !run || run.repo_id !== repo.id) continue;
      if (seeded.id && gh.artifacts.get(seeded.id)) continue;
      const row = gh.artifacts.insert({
        id: seeded.id,
        node_id: "",
        repo_id: repo.id,
        run_id: run.id,
        name: seeded.name,
        size_in_bytes: seeded.size_in_bytes ?? 0,
        expired: seeded.expired ?? false,
        expires_at: seeded.expires_at ?? new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      });
      gh.artifacts.update(row.id, { node_id: generateNodeId("Artifact", row.id) });
    }
  }

  if (config.oauth_apps) {
    for (const oa of config.oauth_apps) {
      const existing = gh.oauthApps.findOneBy("client_id", oa.client_id);
      if (existing) continue;
      gh.oauthApps.insert({
        client_id: oa.client_id,
        client_secret: oa.client_secret,
        name: oa.name,
        redirect_uris: oa.redirect_uris,
      });
    }
  }

  if (config.apps) {
    for (const a of config.apps) {
      const existingApp = gh.apps.findOneBy("slug", a.slug);
      if (existingApp) continue;

      gh.apps.insert({
        app_id: a.app_id,
        slug: a.slug,
        name: a.name,
        private_key: a.private_key,
        permissions: a.permissions ?? {},
        events: a.events ?? [],
        webhook_url: a.webhook_url ?? null,
        webhook_secret: a.webhook_secret ?? null,
        description: a.description ?? null,
      });

      if (a.installations) {
        for (const inst of a.installations) {
          const account = gh.users.findOneBy("login", inst.account) ?? gh.orgs.findOneBy("login", inst.account);
          if (!account) continue;

          const accountType = gh.users.findOneBy("login", inst.account) ? ("User" as const) : ("Organization" as const);

          const repoIds: number[] = [];
          if (inst.repositories) {
            for (const repoFullName of inst.repositories) {
              const fullName = repoFullName.includes("/") ? repoFullName : `${inst.account}/${repoFullName}`;
              const repo = gh.repos.findOneBy("full_name", fullName);
              if (repo) repoIds.push(repo.id);
            }
          }

          gh.appInstallations.insert({
            installation_id: inst.installation_id,
            app_id: a.app_id,
            account_type: accountType,
            account_id: account.id,
            account_login: inst.account,
            repository_selection: inst.repository_selection ?? "all",
            repository_ids: repoIds,
            permissions: inst.permissions ?? a.permissions ?? {},
            events: inst.events ?? a.events ?? [],
            suspended_at: null,
          });
        }
      }
    }
  }

  if (config.teams) {
    seedTeams(gh, config.teams);
  }

  if (config.collaborators) {
    seedCollaborators(gh, config.collaborators);
  }

  if (config.issues) {
    seedIssues(gh, config.issues);
  }
}

type GitHubSeedTeam = NonNullable<GitHubSeedConfig["teams"]>[number];
type GitHubSeedCollaborator = NonNullable<GitHubSeedConfig["collaborators"]>[number];
type GitHubSeedIssue = NonNullable<GitHubSeedConfig["issues"]>[number];

/** Resolve a login to a seeded user, or throw naming the bad reference. */
function requireUser(gh: GitHubStore, login: string, context: string) {
  const user = gh.users.findOneBy("login", login);
  if (!user) {
    throw new Error(`github seed: ${context} references unknown user "${login}". Seed the user first.`);
  }
  return user;
}

/** Resolve `owner/repo` to a seeded repo, or throw naming the bad reference. */
function requireRepo(gh: GitHubStore, owner: string, repo: string, context: string) {
  const full = `${owner}/${repo}`;
  const found = gh.repos.findOneBy("full_name", full);
  if (!found) {
    throw new Error(`github seed: ${context} references unknown repo "${full}". Seed the repo first.`);
  }
  return found;
}

function seedTeams(gh: GitHubStore, teams: GitHubSeedTeam[]): void {
  teams.forEach((t, index) => {
    const org = gh.orgs.findOneBy("login", t.org);
    if (!org) {
      throw new Error(`github seed: teams[${index}] references unknown org "${t.org}". Seed the org first.`);
    }
    const name = t.name.trim();
    if (!name) {
      throw new Error(
        `github seed: teams[${index}] has an empty name — the REST route rejects it with 422 "name is required".`,
      );
    }
    if (t.privacy !== undefined && t.privacy !== "closed" && t.privacy !== "secret") {
      throw new Error(
        `github seed: teams[${index}] (${t.name}) has invalid privacy "${t.privacy}" — expected "closed" or "secret".`,
      );
    }
    const slug =
      t.slug ??
      (name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") ||
        "team");
    const existing = gh.teams.all().find((x) => x.org_id === org.id && x.slug === slug);
    if (existing && existing.name !== name) {
      throw new Error(
        `github seed: teams[${index}] (${t.name}) collides on slug "${slug}" with team ` +
          `"${existing.name}" in org "${t.org}" — give one of them an explicit \`slug\`.`,
      );
    }
    const row =
      existing ??
      gh.teams.insert({
        node_id: "",
        name,
        slug,
        description: t.description ?? null,
        privacy: t.privacy ?? "closed",
        permission: t.permission ?? "pull",
        org_id: org.id,
        parent_id: null,
        members_count: 0,
        repos_count: 0,
      });
    if (!existing) {
      gh.teams.update(row.id, { node_id: generateNodeId("Team", row.id) });
    }

    for (const raw of t.members ?? []) {
      const login = typeof raw === "string" ? raw : raw.login;
      const role = typeof raw === "string" ? "member" : (raw.role ?? "member");
      if (role !== "member" && role !== "maintainer") {
        throw new Error(
          `github seed: teams[${index}] (${t.name}) has member "${login}" with invalid role "${role}" — ` +
            `expected "member" or "maintainer".`,
        );
      }
      const user = requireUser(gh, login, `teams[${index}] (${t.name})`);
      const already = gh.teamMembers.findBy("team_id", row.id).find((m) => m.user_id === user.id);
      if (already) continue;
      gh.teamMembers.insert({ team_id: row.id, user_id: user.id, role });
    }

    for (const repoRef of t.repos ?? []) {
      const [owner, name] = repoRef.includes("/") ? (repoRef.split("/") as [string, string]) : [t.org, repoRef];
      const repo = requireRepo(gh, owner, name, `teams[${index}] (${t.name})`);
      const already = gh.teamRepos.findBy("team_id", row.id).find((r) => r.repo_id === repo.id);
      if (already) continue;
      gh.teamRepos.insert({ team_id: row.id, repo_id: repo.id });
    }

    gh.teams.update(row.id, {
      members_count: gh.teamMembers.findBy("team_id", row.id).length,
      repos_count: gh.teamRepos.findBy("team_id", row.id).length,
    });
  });
}

function seedCollaborators(gh: GitHubStore, collaborators: GitHubSeedCollaborator[]): void {
  const VALID_PERMISSIONS = new Set(["pull", "triage", "push", "maintain", "admin"]);
  collaborators.forEach((c, index) => {
    const repo = requireRepo(gh, c.owner, c.repo, `collaborators[${index}]`);
    const user = requireUser(gh, c.login, `collaborators[${index}]`);
    const permission = c.permission ?? "push";
    if (!VALID_PERMISSIONS.has(permission)) {
      throw new Error(
        `github seed: collaborators[${index}] (${c.login}) has invalid permission "${permission}" — ` +
          `expected pull, triage, push, maintain, or admin.`,
      );
    }
    const already = gh.collaborators.findBy("repo_id", repo.id).find((x) => x.user_id === user.id);
    if (already) {
      // The config is the source of truth, matching how the REST PUT reconciles
      // an existing grant.
      gh.collaborators.update(already.id, { permission });
      return;
    }
    gh.collaborators.insert({
      repo_id: repo.id,
      user_id: user.id,
      permission,
    });
  });
}

function seedIssues(gh: GitHubStore, issues: GitHubSeedIssue[]): void {
  issues.forEach((iss, index) => {
    const context = `issues[${index}] (${iss.title})`;
    const repo = requireRepo(gh, iss.owner, iss.repo, context);
    // Author defaults to the first seeded real user. Deliberately NOT the repo
    // owner: an org-owned repo's owner is an org, not a user, so defaulting to it
    // would make `user` effectively mandatory for every org repo. `ghost` and
    // `admin` are emulate's own placeholder accounts and are never plausible
    // authors.
    const author = iss.user
      ? requireUser(gh, iss.user, context)
      : (gh.users.all().find((u) => u.login !== "ghost" && u.login !== "admin") ??
        (() => {
          throw new Error(`github seed: ${context} has no \`user\` and no seeded users to default to.`);
        })());

    const assigneeIds = (iss.assignees ?? []).map((a) => requireUser(gh, a, context).id);

    // Labels are created on the repo when absent, matching how the REST route
    // treats label names it hasn't seen.
    const labelIds = (iss.labels ?? []).map((name) => getOrCreateLabel(gh, repo, name).id);

    const state = iss.state ?? "open";
    if (state !== "open" && state !== "closed") {
      throw new Error(`github seed: ${context} has invalid state "${state}" — expected "open" or "closed".`);
    }
    const closed = state === "closed";
    if (iss.state_reason !== undefined) {
      if (!["completed", "not_planned", "reopened"].includes(iss.state_reason)) {
        throw new Error(
          `github seed: ${context} has invalid state_reason "${iss.state_reason}" — ` +
            `expected completed, not_planned, or reopened.`,
        );
      }
      if (!closed) {
        throw new Error(`github seed: ${context} sets state_reason on an open issue — runtime never produces that.`);
      }
    }
    const title = iss.title.trim();
    if (!title) {
      throw new Error(`github seed: ${context} has an empty title — the REST route rejects it too.`);
    }
    const row = insertIssueRow(gh, {
      number: getNextIssueNumber(gh, repo.id),
      repo_id: repo.id,
      title,
      body: iss.body ?? null,
      state,
      state_reason: closed ? (iss.state_reason ?? "completed") : null,
      locked: iss.locked ?? false,
      active_lock_reason: null,
      user_id: author.id,
      assignee_ids: assigneeIds,
      label_ids: labelIds,
      milestone_id: null,
      comments: 0,
      closed_at: null,
      closed_by_id: null,
      is_pull_request: false,
    });

    // Mirror what the REST route maintains alongside the row, so a seeded issue
    // is indistinguishable from a filed one: the repo's open count and the
    // `opened` (plus `closed` for closed issues) timeline events. A closed
    // issue's closed_at is set to its own created_at — the seed instant — so
    // the timeline stays ordered (closed_at is never before created_at).
    if (!closed) {
      adjustRepoOpenIssues(gh, repo.id, 1);
    }
    insertIssueEvent(gh, repo, row.number, "opened", author.id);
    if (closed) {
      gh.issues.update(row.id, { closed_at: row.created_at, closed_by_id: author.id });
      insertIssueEvent(gh, repo, row.number, "closed", author.id);
    }
  });
}

function findInstallationsForRepo(
  gh: GitHubStore,
  ownerLogin: string,
  repoName: string | undefined,
  event: string,
): GitHubAppInstallation[] {
  const ownerEntity = gh.users.findOneBy("login", ownerLogin) ?? gh.orgs.findOneBy("login", ownerLogin);
  if (!ownerEntity) return [];

  const repoEntity = repoName ? gh.repos.findOneBy("full_name", `${ownerLogin}/${repoName}`) : null;

  const results: GitHubAppInstallation[] = [];
  for (const inst of gh.appInstallations.all()) {
    if (inst.account_id !== ownerEntity.id) continue;
    if (inst.suspended_at) continue;

    const ghApp = gh.apps.all().find((a) => a.app_id === inst.app_id);
    if (!ghApp) continue;
    if (!ghApp.events.includes(event) && !ghApp.events.includes("*")) continue;

    if (repoEntity && inst.repository_selection === "selected") {
      if (!inst.repository_ids.includes(repoEntity.id)) continue;
    }

    results.push(inst);
  }
  return results;
}

function enrichPayloadWithInstallation(payload: unknown, installation: GitHubAppInstallation): unknown {
  if (!payload || typeof payload !== "object") return payload;
  return {
    ...(payload as Record<string, unknown>),
    installation: {
      id: installation.installation_id,
      node_id: generateNodeId("Installation", installation.installation_id),
    },
  };
}

async function deliverToAppWebhookUrls(
  gh: GitHubStore,
  event: string,
  action: string | undefined,
  payload: unknown,
  ownerLogin: string,
  repoName: string | undefined,
): Promise<void> {
  const installations = findInstallationsForRepo(gh, ownerLogin, repoName, event);

  for (const inst of installations) {
    const ghApp = gh.apps.all().find((a) => a.app_id === inst.app_id);
    if (!ghApp?.webhook_url) continue;

    const enriched = enrichPayloadWithInstallation(payload, inst);
    const body = JSON.stringify(enriched);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-GitHub-Event": event,
      "X-GitHub-Delivery": String(Date.now()),
    };
    if (ghApp.webhook_secret) {
      const hmac = createHmac("sha256", ghApp.webhook_secret).update(body).digest("hex");
      headers["X-Hub-Signature-256"] = `sha256=${hmac}`;
    }

    try {
      await fetch(ghApp.webhook_url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      // Best-effort delivery
    }
  }
}

export const githubPlugin: ServicePlugin = {
  name: "github",
  register(app: Hono<AppEnv>, store: Store, webhooks: WebhookDispatcher, baseUrl: string, tokenMap?: TokenMap): void {
    const gh = getGitHubStore(store);

    const originalDispatch = webhooks.dispatch.bind(webhooks);
    webhooks.dispatch = async (
      event: string,
      action: string | undefined,
      payload: unknown,
      owner: string,
      repo?: string,
    ): Promise<void> => {
      const installations = findInstallationsForRepo(gh, owner, repo, event);

      const enrichedPayload =
        installations.length > 0 ? enrichPayloadWithInstallation(payload, installations[0]) : payload;

      await originalDispatch(event, action, enrichedPayload, owner, repo);
      await deliverToAppWebhookUrls(gh, event, action, payload, owner, repo);
    };

    const ctx: RouteContext = { app, store, webhooks, baseUrl, tokenMap };
    usersRoutes(ctx);
    reposRoutes(ctx);
    issuesRoutes(ctx);
    pullsRoutes(ctx);
    commentsRoutes(ctx);
    reviewsRoutes(ctx);
    labelsAndMilestonesRoutes(ctx);
    branchesAndGitRoutes(ctx);
    contentsRoutes(ctx);
    statusesRoutes(ctx);
    orgsAndTeamsRoutes(ctx);
    releasesRoutes(ctx);
    webhooksRoutes(ctx);
    searchRoutes(ctx);
    actionsRoutes(ctx);
    checksRoutes(ctx);
    rateLimitRoutes(ctx);
    metaRoutes(ctx);
    oauthRoutes(ctx);
    appsRoutes(ctx);
    graphqlRoutes(ctx);
  },
  seed(store: Store, baseUrl: string): void {
    seedDefaults(store, baseUrl);
  },
};

export default githubPlugin;
