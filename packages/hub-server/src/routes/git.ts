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
} from "../core/http.js";
import {
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  z,
} from "../core/schema.js";

const CreateGitRepoBodySchema = z.object({
  workspaceId: nullishToUndefined(z.string({ error: "字段 workspaceId 必须是字符串" })),
  name: requiredTrimmedString("缺少仓库名称 name"),
  seedFromDir: nullishToUndefined(z.string({ error: "字段 seedFromDir 必须是字符串" })),
});

export async function handleGitManagementRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/git/repos" && !routePath.startsWith("/git/repos/")) {
    return null;
  }

  const method = req.method.toUpperCase();
  const url = new URL(req.url);

  try {
    // GET /api/git/repos?workspaceId=
    if (method === "GET" && routePath === "/git/repos") {
      const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
      const repos = await manager.gitRepos.listRepos(workspaceId);
      return apiOk(requestId, { repos });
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
      const workspaceId = decodeURIComponent(repoItemMatch[1]!);
      const repo = decodeURIComponent(repoItemMatch[2]!);
      const result = await manager.gitRepos.deleteRepo(workspaceId, repo);
      return apiOk(requestId, result);
    }

    // GET /api/git/repos/:workspaceId/:repo/branches
    const branchesMatch = /^\/git\/repos\/([^/]+)\/([^/]+)\/branches$/.exec(routePath);
    if (branchesMatch && method === "GET") {
      const workspaceId = decodeURIComponent(branchesMatch[1]!);
      const repo = decodeURIComponent(branchesMatch[2]!);
      const result = await manager.gitRepos.listBranches(workspaceId, repo);
      return apiOk(requestId, result);
    }

    // GET /api/git/repos/:workspaceId/:repo/diff?base=&head=
    const diffMatch = /^\/git\/repos\/([^/]+)\/([^/]+)\/diff$/.exec(routePath);
    if (diffMatch && method === "GET") {
      const workspaceId = decodeURIComponent(diffMatch[1]!);
      const repo = decodeURIComponent(diffMatch[2]!);
      const base = url.searchParams.get("base")?.trim() || "";
      const head = url.searchParams.get("head")?.trim() || "";
      const result = await manager.gitRepos.diffRefs(workspaceId, repo, base, head);
      return apiOk(requestId, result);
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到内部 Git 管理路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
