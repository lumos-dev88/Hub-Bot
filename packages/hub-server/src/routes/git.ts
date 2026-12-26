/**
 * Hub-Bot — Internal Bare Git Management REST Routes (`/api/git/*`)
 *
 * Standard `ApiEnvelope` + `X-Request-Id` + Zod v4 validation + `423 HUB_LOCKED` on writes.
 */

import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
  safeDecodeUriComponent,
} from "../core/http.js";
import {
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  z,
} from "../core/schema.js";
import { resolveGitTopLevel } from "../git/store.js";

const CreateGitRepoBodySchema = z.object({
  workspaceId: nullishToUndefined(z.string({ error: "字段 workspaceId 必须是字符串" })),
  name: requiredTrimmedString("缺少仓库名称 name"),
  seedFromDir: nullishToUndefined(z.string({ error: "字段 seedFromDir 必须是字符串" })),
});

const SyncWorkspaceGitBodySchema = z.object({
  workspaceId: nullishToUndefined(z.string({ error: "字段 workspaceId 必须是字符串" })),
  repoName: nullishToUndefined(z.string({ error: "字段 repoName 必须是字符串" })),
  branch: nullishToUndefined(z.string({ error: "字段 branch 必须是字符串" })),
});

const MergeGitBranchBodySchema = z.object({
  sourceBranch: requiredTrimmedString("缺少待合入分支 sourceBranch"),
  targetBranch: nullishToUndefined(z.string({ error: "字段 targetBranch 必须是字符串" })),
  expectedHeadSha: nullishToUndefined(z.string({ error: "字段 expectedHeadSha 必须是字符串" })),
  strategy: nullishToUndefined(
    z.enum(["merge", "squash", "ff-only"], {
      error: "字段 strategy 必须是 merge、squash 或 ff-only",
    }),
  ),
  commitMessage: nullishToUndefined(z.string({ error: "字段 commitMessage 必须是字符串" })),
  deleteSourceBranch: nullishToUndefined(z.boolean({ error: "字段 deleteSourceBranch 必须是布尔值" })),
  syncToLocalWorkspace: nullishToUndefined(z.boolean({ error: "字段 syncToLocalWorkspace 必须是布尔值" })),
});

export async function handleGitManagementRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  const isRepoRoute = routePath === "/git/repos" || routePath.startsWith("/git/repos/");
  const isWorktreeRoute =
    routePath === "/git/worktrees" || routePath.startsWith("/git/worktrees/");
  if (!isRepoRoute && !isWorktreeRoute) {
    return null;
  }

  const method = req.method.toUpperCase();
  const url = new URL(req.url);

  try {
    // GET /api/git/worktrees?workspaceId= (pure read-only, zero disk writes)
    if (method === "GET" && routePath === "/git/worktrees") {
      const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
      const result = await manager.listGitWorktrees(workspaceId);
      return apiOk(requestId, result);
    }

    // DELETE /api/git/worktrees/:taskId?force=true|false
    const worktreeItemMatch = /^\/git\/worktrees\/([^/]+)$/.exec(routePath);
    if (worktreeItemMatch && method === "DELETE") {
      if (manager.isHubLocked()) {
        throw AppError.locked("Hub 当前处于紧急锁定状态，禁止清理隔离 worktree");
      }
      const taskId = safeDecodeUriComponent(worktreeItemMatch[1]!, "taskId");
      const force = url.searchParams.get("force")?.trim().toLowerCase() === "true";
      const result = await manager.cleanupTaskWorktree(taskId, { force });
      return apiOk(requestId, result);
    }

    // GET /api/git/repos?workspaceId=
    if (method === "GET" && routePath === "/git/repos") {
      const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
      const repos = await manager.gitRepos.listRepos(workspaceId);
      return apiOk(requestId, { repos });
    }

    // POST /api/git/repos/sync-workspace
    if (method === "POST" && routePath === "/git/repos/sync-workspace") {
      if (manager.isHubLocked()) {
        throw AppError.locked("Hub 当前处于紧急锁定状态，禁止同步项目内部 Git 仓库");
      }
      let body: Partial<z.output<typeof SyncWorkspaceGitBodySchema>> = {};
      const rawText = await req.text();
      if (rawText.trim()) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          throw new AppError(400, "INVALID_JSON", "请求体不是合法的 JSON");
        }
        const checked = SyncWorkspaceGitBodySchema.safeParse(parsedJson);
        if (!checked.success) {
          throw AppError.badRequest(
            checked.error.issues[0]?.message || "同步参数不合法",
            "VALIDATION_ERROR",
          );
        }
        body = checked.data;
      }
      const workspaceId = body.workspaceId?.trim() || manager.store.defaultWorkspaceId();
      const result = await manager.syncWorkspaceInternalRepo(workspaceId, {
        repoName: body.repoName,
        branch: body.branch,
      });
      return apiOk(requestId, result);
    }

    // POST /api/git/repos
    if (method === "POST" && routePath === "/git/repos") {
      if (manager.isHubLocked()) {
        throw AppError.locked("Hub 当前处于紧急锁定状态，禁止创建内部 Git 仓库");
      }
      const body = await parseBodyWithSchema(req, CreateGitRepoBodySchema);
      const workspaceId = body.workspaceId?.trim() || manager.store.defaultWorkspaceId();
      const repo = await manager.gitRepos.createRepo({
        workspaceId,
        name: body.name,
        seedFromDir: body.seedFromDir,
      });
      return apiOk(requestId, { repo }, { status: 201 });
    }

    // DELETE /api/git/repos/:workspaceId/:repo
    const repoItemMatch = /^\/git\/repos\/([^/]+)\/([^/]+)$/.exec(routePath);
    if (repoItemMatch && method === "DELETE") {
      if (manager.isHubLocked()) {
        throw AppError.locked("Hub 当前处于紧急锁定状态，禁止删除内部 Git 仓库");
      }
      const workspaceId = safeDecodeUriComponent(repoItemMatch[1]!, "workspaceId");
      const repo = safeDecodeUriComponent(repoItemMatch[2]!, "repo");
      const result = await manager.gitRepos.deleteRepo(workspaceId, repo);
      return apiOk(requestId, result);
    }

    // GET /api/git/repos/:workspaceId/:repo/branches
    const branchesMatch = /^\/git\/repos\/([^/]+)\/([^/]+)\/branches$/.exec(routePath);
    if (branchesMatch && method === "GET") {
      const workspaceId = safeDecodeUriComponent(branchesMatch[1]!, "workspaceId");
      const repo = safeDecodeUriComponent(branchesMatch[2]!, "repo");
      const result = await manager.gitRepos.listBranches(workspaceId, repo);
      return apiOk(requestId, result);
    }

    // GET /api/git/repos/:workspaceId/:repo/diff?base=&head=&path=
    const diffMatch = /^\/git\/repos\/([^/]+)\/([^/]+)\/diff$/.exec(routePath);
    if (diffMatch && method === "GET") {
      const workspaceId = safeDecodeUriComponent(diffMatch[1]!, "workspaceId");
      const repo = safeDecodeUriComponent(diffMatch[2]!, "repo");
      const base = url.searchParams.get("base")?.trim() || "";
      const head = url.searchParams.get("head")?.trim() || "";
      const filePath = url.searchParams.get("path")?.trim() || undefined;
      const result = await manager.gitRepos.diffRefs(workspaceId, repo, base, head, {
        path: filePath,
      });
      return apiOk(requestId, result);
    }

    // POST /api/git/repos/:workspaceId/:repo/merge
    const mergeMatch = /^\/git\/repos\/([^/]+)\/([^/]+)\/merge$/.exec(routePath);
    if (mergeMatch && method === "POST") {
      if (manager.isHubLocked()) {
        throw AppError.locked("Hub 当前处于紧急锁定状态，禁止合流内部 Git 分支");
      }
      const workspaceId = safeDecodeUriComponent(mergeMatch[1]!, "workspaceId");
      const repo = safeDecodeUriComponent(mergeMatch[2]!, "repo");
      const body = await parseBodyWithSchema(req, MergeGitBranchBodySchema);

      let syncBackToLocalDir: string | undefined;
      if (body.syncToLocalWorkspace !== false) {
        try {
          const source = await manager.resolveWorkspaceGitSource(workspaceId, {
            repoName: repo,
            branch: body.targetBranch,
          });
          if (source.mode === "internal" && source.localDir) {
            const gitTop = await resolveGitTopLevel(source.localDir);
            if (gitTop) {
              await manager.gitRepos.ensureSyncedFromLocalDir({
                workspaceId,
                name: repo,
                localDir: source.localDir,
                branch: body.targetBranch,
                preserveAheadBare: true,
              });
              syncBackToLocalDir = source.localDir;
            }
          }
        } catch {
          // Workspace may not have a configured local Git root; proceed with pure bare repo merge.
        }
      }

      const result = await manager.gitRepos.mergeBranchIntoMain({
        workspaceId,
        name: repo,
        sourceBranch: body.sourceBranch,
        targetBranch: body.targetBranch,
        expectedHeadSha: body.expectedHeadSha,
        strategy: body.strategy,
        commitMessage: body.commitMessage,
        deleteSourceBranch: body.deleteSourceBranch,
        syncBackToLocalDir,
      });

      const reconciliation = await manager.reconcileWorktreesAfterMerge({
        workspaceId,
        repoName: result.name,
        sourceBranch: result.sourceBranch,
        sourceCommit: result.sourceCommit,
        mergedCommit: result.mergedCommit,
      });

      return apiOk(requestId, {
        ...result,
        ...(reconciliation.cleanedWorktreeTaskIds.length > 0
          ? { cleanedWorktreeTaskIds: reconciliation.cleanedWorktreeTaskIds }
          : {}),
        ...(reconciliation.worktreeCleanupWarnings.length > 0
          ? { worktreeCleanupWarnings: reconciliation.worktreeCleanupWarnings }
          : {}),
      });
    }

    // DELETE /api/git/repos/:workspaceId/:repo/branch?name=bot/...
    const deleteBranchMatch = /^\/git\/repos\/([^/]+)\/([^/]+)\/branch$/.exec(routePath);
    if (deleteBranchMatch && method === "DELETE") {
      if (manager.isHubLocked()) {
        throw AppError.locked("Hub 当前处于紧急锁定状态，禁止删除内部 Git 分支");
      }
      const workspaceId = safeDecodeUriComponent(deleteBranchMatch[1]!, "workspaceId");
      const repo = safeDecodeUriComponent(deleteBranchMatch[2]!, "repo");
      const branchName = url.searchParams.get("name")?.trim() || "";
      const result = await manager.gitRepos.deleteBranch(workspaceId, repo, branchName);
      return apiOk(requestId, result);
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到内部 Git 管理路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
