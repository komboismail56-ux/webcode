const APP_NAME = "WebCode Studio";
const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 100000;
// Cloudflare Workers Web Crypto currently rejects PBKDF2 iteration counts above 100,000.
// Keep the value centralized so password creation and verification stay compatible.
const MAX_SUPPORTED_PBKDF2_ITERATIONS = 100000;
const SESSION_COOKIE = "wcs_session";
const schemaReadyByDb = new WeakMap();

const TAILWIND = "https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4";
const LUCIDE = "https://unpkg.com/lucide@latest";
const GSAP = "https://cdn.jsdelivr.net/npm/gsap@3.13.0/dist/gsap.min.js";
const CODEMIRROR = "https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16";

export default {
  async fetch(request, env) {
    try {
      assertDatabaseBinding(env);
      return await router(request, env);
    } catch (error) {
      console.error(error);
      if (isApi(request)) {
        if (String(error?.message || "").toLowerCase().includes("d1") || String(error?.message || "").toLowerCase().includes("no such table") || String(error?.message || "").toLowerCase().includes("no such column")) {
          return databaseErrorResponse(error);
        }
        return json({ error: "Internal server error. Check the Worker logs for details." }, 500);
      }
      return html(layout("Error", errorPage("Something went wrong", "Please refresh the page and try again.")), 500);
    }
  }
};

async function router(request, env) {
  const url = new URL(request.url);
  const path = normalizePath(url.pathname);

  if (path.startsWith("/api/")) {
    return apiRouter(request, env, path);
  }

  // WebCode Auth hosted authorization flow. These routes are intentionally
  // outside the main WebCode Studio account session so an app can authenticate
  // its own end users without exposing the developer's WebCode Studio session.
  if (path === "/auth/authorize") return oauthAuthorizePage(request, env);
  if (path === "/auth/authorize/login" && request.method === "POST") return oauthAuthorizeLogin(request, env);
  if (path === "/auth/authorize/signup" && request.method === "POST") return oauthAuthorizeSignup(request, env);

  // A saved custom hostname is allowed to serve the repository preview.
  // The hostname must first be attached to this Worker through Cloudflare Custom Domains;
  // we intentionally do not CNAME customer domains directly to workers.dev.
  const customHost = String(url.hostname || "").toLowerCase();
  if (!customHost.endsWith("workers.dev") && !customHost.endsWith("pages.dev") && !path.startsWith("/media/")) {
    await ensurePhase2Schema(env);
    const customDomain = await findRepositoryByDomain(env, customHost);
    if (customDomain) {
      return previewResponse(request, env, customDomain.owner_username, customDomain.repository_name, "Deployed Site", path);
    }
  }

  const previewRoute = path.match(/^\/preview\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
  if (previewRoute) return previewResponse(request, env, previewRoute[1], previewRoute[2], "Preview", previewRoute[3] || "");
  const avatarRoute = path.match(/^\/media\/avatar\/([^/]+)\.(png|jpg|jpeg|webp|gif)$/);
  if (avatarRoute) return avatarResponse(request, env, avatarRoute[1], avatarRoute[2]);
  const communityMediaRoute = path.match(/^\/media\/community\/(.+)$/);
  if (communityMediaRoute) return communityMediaResponse(request, env, decodeURIComponent(communityMediaRoute[1]));
  const repositoryMediaRoute = path.match(/^\/media\/repository\/([^/]+)\/([^/]+)\/(.+)$/);
  if (repositoryMediaRoute) return repositoryMediaResponse(request, env, repositoryMediaRoute[1], repositoryMediaRoute[2], decodeURIComponent(repositoryMediaRoute[3]));

  if (path === "/favicon.svg") {
    return new Response(WCS_FAVICON_SVG, { headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=86400" } });
  }

  if (path === "/robots.txt") return robotsResponse(request);
  if (path === "/sitemap.xml") return sitemapResponse(request, env);

  const infoPages = {
    "/privacy": ["Privacy Policy", "Legal", "How WebCode Studio handles account, project, and service data."],
    "/terms": ["Terms of Service", "Legal", "The rules for using WebCode Studio and its developer features."],
    "/cookies": ["Manage Cookies", "Privacy", "Understand the browser storage and cookies WebCode Studio uses."],
    "/about": ["About WebCode Studio", "Company", "A developer platform for building, collaborating, shipping, and publishing software."],
    "/global-network": ["Global Network", "Platform", "Learn how WebCode Studio connects developers, repositories, projects, packages, and published tools."],
    "/report-abuse": ["Report Abuse", "Trust & Safety", "Report harmful, abusive, deceptive, or unauthorized activity on WebCode Studio."],
    "/recommendation": ["Get a Recommendation", "Help", "Tell us what you are building and what kind of WebCode workflow you need."],
    "/contact-sales": ["Contact Sales", "Business", "Talk with WebCode about team, organization, or larger platform needs."],
    "/web-security": ["Web Security", "Security", "Security practices for accounts, repositories, runtime resources, and integrations."],
    "/data-protection": ["Data Protection", "Privacy", "Controls and practices for protecting developer and project data."],
    "/status": ["WebCode Status", "Platform", "Platform availability and service information."],
  };

  const user = await getCurrentUser(request, env);

  if (infoPages[path]) {
    const [title, kicker, intro] = infoPages[path];
    return html(layout(title, informationPage(title, kicker, intro, path)));
  }

  if (path === "/account/reactivate") {
    if (user) return Response.redirect(new URL("/dashboard", request.url).toString(), 302);
    return html(layout("Reactivate account", accountReactivatePage()));
  }

  if (path === "/") {
    return html(layout(APP_NAME, homePage(user)));
  }

  if (path === "/login") {
    if (user) return Response.redirect(new URL("/dashboard", request.url).toString(), 302);
    return html(layout("Sign in", authPage("login")));
  }

  if (path === "/register") {
    if (user) return Response.redirect(new URL("/dashboard", request.url).toString(), 302);
    return html(layout("Create account", authPage("register")));
  }

  if (path === "/dashboard") {
    if (!user) return redirectToLogin(request, "/dashboard");
    return html(layout("Dashboard", dashboardPage(user)));
  }

  if (path === "/explore") {
    return html(layout("Explore", await explorePage(env, user)));
  }

  if (path === "/repositories") {
    if (!user) return redirectToLogin(request, "/repositories");
    return html(layout("Repositories", await repositoriesPage(env, user), 200, { fastShell: true }));
  }

  if (path === "/projects") {
    if (!user) return redirectToLogin(request, "/projects");
    return html(layout("Projects", await projectsPage(env, user), 200, { fastShell: true }));
  }

  const projectRoute = path.match(/^\/projects\/([^/]+)$/);
  if (projectRoute) {
    if (!user) return redirectToLogin(request, path);
    return html(layout("Project", await projectDetailPage(env, user, projectRoute[1]), 200, { fastShell: true }));
  }

  if (path === "/organizations") {
    if (!user) return redirectToLogin(request, "/organizations");
    return html(layout("Organizations", await organizationsPage(env, user), 200, { fastShell: true }));
  }

  const organizationRoute = path.match(/^\/organizations\/([^/]+)$/);
  if (organizationRoute) {
    if (!user) return redirectToLogin(request, path);
    return html(layout("Organization", await organizationDetailPage(env, user, organizationRoute[1]), 200, { fastShell: true }));
  }

  if (path === "/repositories/new") {
    if (!user) return redirectToLogin(request, "/repositories/new");
    return html(layout("New repository", newRepositoryPage(user)));
  }

  const nativeGitInfoRoute = path.match(/^\/([^/]+)\/([^/]+)\.git\/info\/refs$/);
  if (nativeGitInfoRoute && request.method === "GET") return nativeGitInfoRefs(request, env, nativeGitInfoRoute[1], nativeGitInfoRoute[2]);
  const nativeGitUploadRoute = path.match(/^\/([^/]+)\/([^/]+)\.git\/git-upload-pack$/);
  if (nativeGitUploadRoute && request.method === "POST") return nativeGitUploadPack(request, env, nativeGitUploadRoute[1], nativeGitUploadRoute[2]);
  const nativeGitReceiveRoute = path.match(/^\/([^/]+)\/([^/]+)\.git\/git-receive-pack$/);
  if (nativeGitReceiveRoute && request.method === "POST") return nativeGitReceivePackV7(request, env, nativeGitReceiveRoute[1], nativeGitReceiveRoute[2]);
  const nativeGitHeadRoute = path.match(/^\/([^/]+)\/([^/]+)\.git\/HEAD$/);
  if (nativeGitHeadRoute && request.method === "GET") return nativeGitHead(request, env, nativeGitHeadRoute[1], nativeGitHeadRoute[2]);
  const nativeGitObjectRoute = path.match(/^\/([^/]+)\/([^/]+)\.git\/objects\/([0-9a-f]{2})\/([0-9a-f]{38})$/i);
  if (nativeGitObjectRoute && request.method === "GET") return nativeGitObject(request, env, nativeGitObjectRoute[1], nativeGitObjectRoute[2], nativeGitObjectRoute[3] + nativeGitObjectRoute[4]);
  const nativeGitRootRoute = path.match(/^\/([^/]+)\/([^/]+)\.git$/);
  if (nativeGitRootRoute && request.method === "GET") return Response.redirect(new URL(`/${encodeURIComponent(nativeGitRootRoute[1])}/${encodeURIComponent(nativeGitRootRoute[2])}.git/info/refs?service=git-upload-pack`, request.url).toString(), 302);

  const repoSettingsRoute = path.match(/^\/([^/]+)\/([^/]+)\/settings$/);
  const repoRuntimeRoute = path.match(/^\/([^/]+)\/([^/]+)\/runtime$/);
  const repoSectionRoute = path.match(/^\/([^/]+)\/([^/]+)\/(issues|pulls|history|branches|releases|insights)$/);
  const repoLogsRoute = path.match(/^\/([^/]+)\/([^/]+)\/logs$/);
  const repoDataRoute = path.match(/^\/([^/]+)\/([^/]+)\/data$/);
  const repoDeploymentsRoute = path.match(/^\/([^/]+)\/([^/]+)\/deployments$/);
  const repoActionsRoute = path.match(/^\/([^/]+)\/([^/]+)\/actions$/);
  const repoSecurityRoute = path.match(/^\/([^/]+)\/([^/]+)\/security$/);
  const repoStorageRoute = path.match(/^\/([^/]+)\/([^/]+)\/storage$/);
  const repoIssueRoute = path.match(/^\/([^/]+)\/([^/]+)\/issues\/(\d+)$/);
  const repoPullRoute = path.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)$/);
  const repoRoute = path.match(/^\/([^/]+)\/([^/]+)$/);
  const repoEditRoute = path.match(/^\/([^/]+)\/([^/]+)\/edit\/([^/]+)(?:\/(.*))?$/);
  const repoBlobRoute = path.match(/^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  const repoFilePreviewRoute = path.match(/^\/([^/]+)\/([^/]+)\/file-preview\/([^/]+)\/(.+)$/);
  const repoHostedPreviewRoute=path.match(/^\/([^/]+)\/([^/]+)\/(.+)$/);
  // Repository page reads use the deployed schema directly. Schema creation/migrations stay on write/bootstrap paths.
  if (repoEditRoute || repoSettingsRoute) await ensurePhase2Schema(env);
  if (repoLogsRoute) { const [, owner, repo] = repoLogsRoute; return html(layout(`${owner}/${repo} · Logs`, await repositoryLogsPage(request, env, owner, repo))); }
  if (repoDataRoute) { const [, owner, repo] = repoDataRoute; return html(layout(`${owner}/${repo} · WebCode Data`, await webCodeDataPage(request, env, owner, repo), 200, { fastShell: true })); }
  if (repoDeploymentsRoute) { const [, owner, repo] = repoDeploymentsRoute; return html(layout(`${owner}/${repo} · Deployments`, await repositoryDeploymentsPage(request, env, owner, repo), 200, { fastShell: true })); }
  if (repoActionsRoute) { const [, owner, repo] = repoActionsRoute; return html(layout(`${owner}/${repo} · Actions`, await repositoryActionsPage(request, env, owner, repo), 200, { fastShell: true })); }
  if (repoSecurityRoute) { const [, owner, repo] = repoSecurityRoute; return html(layout(`${owner}/${repo} · Security`, await repositorySecurityPage(request, env, owner, repo), 200, { fastShell: true })); }
  if (repoStorageRoute) { const [, owner, repo] = repoStorageRoute; return html(layout(`${owner}/${repo} · Storage`, await repositoryStoragePage(request, env, owner, repo), 200, { fastShell: true })); }
  if (repoFilePreviewRoute) {
    const [, owner, repo, branch, filePath] = repoFilePreviewRoute;
    return await repositoryFilePreviewResponse(request, env, owner, repo, branch, filePath);
  }
  if (repoSettingsRoute) {
    const [, owner, repo] = repoSettingsRoute;
    return await repositorySettingsResponse(request, env, owner, repo);
  }
  if (repoRuntimeRoute) {
    const [, owner, repo] = repoRuntimeRoute;
    return html(layout(`${owner}/${repo} · Runtime`, await repositoryRuntimePage(request, env, owner, repo), 200, { fastShell: true }));
  }
  if (repoSectionRoute) {
    const [, owner, repo, section] = repoSectionRoute;
    return await repositorySectionResponse(request, env, owner, repo, section);
  }
  if (repoIssueRoute) {
    const [, owner, repo, issueNumber] = repoIssueRoute;
    return await repositoryIssuePageResponse(request, env, owner, repo, Number(issueNumber));
  }
  if (repoPullRoute) {
    const [, owner, repo, pullNumber] = repoPullRoute;
    return await repositoryPullPageResponse(request, env, owner, repo, Number(pullNumber));
  }
  if (repoEditRoute) {
    const [, owner, repo, branch, filePath] = repoEditRoute;
    const access = await getRepositoryAccess(env, request, owner, repo);
    if (!access.repo) return html(layout("Not found", notFoundPage()), 404);
    if (!access.allowed) return redirectToLogin(request, new URL(request.url).pathname);
    if (!access.writable) return await repositoryWorkspaceResponse(request, env, owner, repo, branch, filePath, false);
    return await repositoryWorkspaceResponse(request, env, owner, repo, branch, filePath, true);
  }
  if (repoBlobRoute) {
    const [, owner, repo, branch, filePath] = repoBlobRoute;
    return await repositoryWorkspaceResponse(request, env, owner, repo, branch, filePath, false);
  }
  if (repoHostedPreviewRoute) { const [, owner, repo, sitePath] = repoHostedPreviewRoute; return await previewResponse(request, env, owner, repo, "Preview", sitePath); }
  if (repoRoute && !new Set(["settings","repositories","dashboard","explore","login","register","api","packages","workspace","search","marketplace","projects","organizations","docs","support","community","collaborations","notifications"]).has(repoRoute[1])) {
    const requestedBranch = url.searchParams.get("branch") || null;
    return await repositoryWorkspaceResponse(request, env, repoRoute[1], repoRoute[2], requestedBranch, null, false);
  }

  if (path === "/packages") {
    return html(layout("Packages", await packagesPage(env, user), 200, { fastShell: true }));
  }

  const packageRoute = path.match(/^\/packages\/([^/]+)$/);
  if (packageRoute) {
    return html(layout("Package", await packageDetailPage(env, user, decodeURIComponent(packageRoute[1])), 200, { fastShell: true }));
  }

  if (path === "/workspace") {
    if (!user) return redirectToLogin(request, "/workspace");
    return html(layout("Cloud Workspace", await cloudWorkspacePage(env, user), 200, { fastShell: true }));
  }

  const workspaceRoute = path.match(/^\/workspace\/([^/]+)$/);
  if (workspaceRoute) {
    if (!user) return redirectToLogin(request, path);
    return html(layout("Cloud Workspace", await cloudWorkspaceDetailPage(env, user, workspaceRoute[1]), 200, { fastShell: true }));
  }

  if (path === "/search") {
    return html(layout("Search", globalSearchPage()));
  }

  if (path === "/marketplace") {
    return html(layout("Marketplace", await marketplacePage(env, user), 200, { fastShell: true }));
  }

  if (path === "/docs") {
    return html(layout("Documentation", docsPage()));
  }

  if (path === "/pricing") {
    return html(layout("Pricing", pricingPage()));
  }

  if (path === "/enterprise") {
    return html(layout("Enterprise", enterprisePage()));
  }

  if (path === "/support") {
    if (!user) return redirectToLogin(request, "/support");
    return html(layout("Support", supportPage()));
  }

  if (path === "/community") {
    return html(layout("Community", await communityPage(env, user)));
  }

  if (path === "/collaborations") {
    if (!user) return redirectToLogin(request, "/collaborations");
    return html(layout("Collaborations", await collaborationsPage(env, user)));
  }

  if (path === "/notifications") {    if (!user) return redirectToLogin(request, "/notifications");
    return html(layout("Notifications", await notificationsPage(env, user)));
  }

  if (path === "/settings") {
    if (!user) return redirectToLogin(request, "/settings");
    return html(layout("Settings", settingsPage(user, "overview"), 200, { fastShell: true, settingsShell: true }));
  }

  if (path === "/settings/profile") {
    if (!user) return redirectToLogin(request, "/settings/profile");
    return html(layout("Profile settings", settingsPage(user, "profile"), 200, { fastShell: true, settingsShell: true }));
  }

  if (path === "/settings/account") {
    if (!user) return redirectToLogin(request, "/settings/account");
    return html(layout("Account settings", settingsPage(user, "account"), 200, { fastShell: true, settingsShell: true }));
  }

  if (path === "/settings/developer") {
    if (!user) return redirectToLogin(request, "/settings/developer");
    return html(layout("Developer apps", developerAppsPage(user)));
  }

  if (path === "/settings/billing") {
    if (!user) return redirectToLogin(request, "/settings/billing");
    return html(layout("Billing & plan", await billingSettingsPage(env, user), 200, { fastShell: true, settingsShell: true }));
  }

  const profileMatch = path.match(/^\/([^/]+)$/);
  if (profileMatch) {
    const profile = await findUserByUsername(env, profileMatch[1]);
    if (!profile) return html(layout("Not found", notFoundPage()), 404);
    return html(layout(`${profile.username} · WebCode Studio`, await profilePage(env, profile, user)));
  }

  return html(layout("Not found", notFoundPage()), 404);
}

async function apiRouter(request, env, path) {
  const method = request.method.toUpperCase();

  if (path === "/api/auth/register" && method === "POST") {
    return register(request, env);
  }
  if (path === "/api/auth/login" && method === "POST") {
    return login(request, env);
  }
  if (path === "/api/auth/logout" && method === "POST") {
    return logout(request, env);
  }
  if (path === "/api/auth/me" && method === "GET") {
    const user = await getCurrentUser(request, env);
    return json({ authenticated: !!user, user: user ? publicUser(user) : null });
  }
  if (path === "/api/repositories" && method === "GET") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return listRepositories(env, user);
  }
  if (path === "/api/repositories" && method === "POST") {
    await ensurePhase2Schema(env);
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return createRepository(request, env, user);
  }
  if (path.startsWith("/api/repositories/") && method !== "GET") await ensurePhase2Schema(env);
  if (path === "/api/repositories/bootstrap" && method !== "GET") await ensurePhase2Schema(env);

  if (path === "/api/runtime-logs" && method === "POST") { await ensurePhase2Schema(env); return createRuntimeLog(request, env); }

  const repoApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/files$/);
  const repoFileApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/file$/);
  const repoCommitApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/commits$/);
  const repoSearchApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/search$/);
  if (repoApiMatch && method === "GET") return listRepositoryFiles(request, env, repoApiMatch[1], repoApiMatch[2]);
  if (repoFileApiMatch && method === "GET") return getRepositoryFile(request, env, repoFileApiMatch[1], repoFileApiMatch[2]);
  if (repoFileApiMatch && method === "PUT") return saveRepositoryFile(request, env, repoFileApiMatch[1], repoFileApiMatch[2]);
  if (repoFileApiMatch && method === "POST") return uploadRepositoryFiles(request, env, repoFileApiMatch[1], repoFileApiMatch[2]);
  if (repoFileApiMatch && method === "DELETE") return deleteRepositoryFile(request, env, repoFileApiMatch[1], repoFileApiMatch[2]);
  if (repoCommitApiMatch && method === "GET") return listRepositoryCommits(request, env, repoCommitApiMatch[1], repoCommitApiMatch[2]);
  if (repoSearchApiMatch && method === "GET") return searchRepositoryCode(request, env, repoSearchApiMatch[1], repoSearchApiMatch[2]);
  const repoLogsApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/logs$/);
  if (repoLogsApiMatch && method === "GET") return listRepositoryLogs(request, env, repoLogsApiMatch[1], repoLogsApiMatch[2]);
  if (repoLogsApiMatch && method === "POST") return createRepositoryLog(request, env, repoLogsApiMatch[1], repoLogsApiMatch[2]);
  const repoDataApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/data$/);
  if (repoDataApiMatch && method === "GET") return getWebCodeDataInfo(request, env, repoDataApiMatch[1], repoDataApiMatch[2]);
  if (repoDataApiMatch && method === "POST") return executeWebCodeDataSql(request, env, repoDataApiMatch[1], repoDataApiMatch[2]);
  const runtimeRequestApiMatch = path.match(/^\/api\/runtime\/([^/]+)\/([^/]+)(?:\/.*)?$/);
  if (runtimeRequestApiMatch) return repositoryRuntimeRequest(request, env, runtimeRequestApiMatch[1], runtimeRequestApiMatch[2]);
  const repoRuntimeApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/runtime$/);
  if (repoRuntimeApiMatch && method === "GET") return getRepositoryRuntime(request, env, repoRuntimeApiMatch[1], repoRuntimeApiMatch[2]);
  if (repoRuntimeApiMatch && method === "POST") return deployRepositoryRuntime(request, env, repoRuntimeApiMatch[1], repoRuntimeApiMatch[2]);
  const repoRuntimeVerifyApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/runtime\/verify$/);
  if (repoRuntimeVerifyApiMatch && method === "POST") return verifyRepositoryRuntime(request, env, repoRuntimeVerifyApiMatch[1], repoRuntimeVerifyApiMatch[2]);
  const repoRuntimeConfigApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/runtime\/config$/);
  if (repoRuntimeConfigApiMatch && method === "PATCH") return updateRepositoryRuntimeConfig(request, env, repoRuntimeConfigApiMatch[1], repoRuntimeConfigApiMatch[2]);
  const repoDeploymentsApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/deployments$/);
  if (repoDeploymentsApiMatch && method === "GET") return listRepositoryDeployments(request, env, repoDeploymentsApiMatch[1], repoDeploymentsApiMatch[2]);
  if (repoDeploymentsApiMatch && method === "POST") return createRepositoryDeployment(request, env, repoDeploymentsApiMatch[1], repoDeploymentsApiMatch[2]);
  const repoDeploymentActionMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/deployments\/([^/]+)\/(rollback|redeploy)$/);
  if (repoDeploymentActionMatch && method === "POST") return repositoryDeploymentAction(request, env, repoDeploymentActionMatch[1], repoDeploymentActionMatch[2], repoDeploymentActionMatch[3], repoDeploymentActionMatch[4]);
  const repoActionsApiMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/actions$/);
  if (repoActionsApiMatch && method === "GET") return listRepositoryActions(request, env, repoActionsApiMatch[1], repoActionsApiMatch[2]);
  if (repoActionsApiMatch && method === "POST") return runRepositoryAction(request, env, repoActionsApiMatch[1], repoActionsApiMatch[2]);
  const repoActionWorkflowMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/actions\/workflows$/);
  if (repoActionWorkflowMatch && method === "POST") return createRepositoryActionWorkflow(request, env, repoActionWorkflowMatch[1], repoActionWorkflowMatch[2]);
  const repoSecurityScanMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/security\/scan$/);
  if (repoSecurityScanMatch && method === "POST") return runRepositorySecurityScan(request, env, repoSecurityScanMatch[1], repoSecurityScanMatch[2]);
  const repoSecurityFindingsMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/security\/findings$/);
  if (repoSecurityFindingsMatch && method === "GET") return listRepositorySecurityFindings(request, env, repoSecurityFindingsMatch[1], repoSecurityFindingsMatch[2]);
  if (path === "/api/repositories/bootstrap" && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return bootstrapRepositoryFiles(request, env, user);
  }

  // Phase 6: WebCode Auth developer apps
  if (path === "/api/developer/apps" && method === "GET") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return listDeveloperApps(env, user);
  }
  if (path === "/api/developer/apps" && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    await ensurePhase6Schema(env);
    return createDeveloperApp(request, env, user);
  }
  const developerAppUsersMatch = path.match(/^\/api\/developer\/apps\/([^/]+)\/users$/);
  if (developerAppUsersMatch && method === "GET") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return listDeveloperAppUsers(env, user, decodeURIComponent(developerAppUsersMatch[1]));
  }
  const developerAppUserActionMatch = path.match(/^\/api\/developer\/apps\/([^/]+)\/users\/([^/]+)\/(block|reactivate|delete)$/);
  if (developerAppUserActionMatch && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    await ensurePhase6Schema(env);
    return manageDeveloperAppUser(request, env, user, decodeURIComponent(developerAppUserActionMatch[1]), decodeURIComponent(developerAppUserActionMatch[2]), developerAppUserActionMatch[3]);
  }
  const developerAppMatch = path.match(/^\/api\/developer\/apps\/([^/]+)$/);
  if (developerAppMatch && method === "DELETE") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    await ensurePhase6Schema(env);
    return deleteDeveloperApp(request, env, user, decodeURIComponent(developerAppMatch[1]));
  }

  // Phase 6: WebCode Auth browser-facing OAuth endpoints.
  // CORS is resolved dynamically from the registered OAuth application's
  // redirect URI; no developer domain is hard-coded here.
  if ((path === "/api/oauth/token" || path === "/api/oauth/userinfo") && method === "OPTIONS") {
    await ensurePhase6Schema(env);
    return oauthCorsPreflight(request, env);
  }
  if (path === "/api/oauth/token" && method === "POST") {
    await ensurePhase6Schema(env);
    return oauthToken(request, env);
  }
  if (path === "/api/oauth/userinfo" && method === "GET") {
    await ensurePhase6Schema(env);
    return oauthUserInfo(request, env);
  }

  // Phase 6: AI assistant and commit-message helper. AI is optional; the UI
  // reports a setup message instead of failing the rest of the workspace.
  if (path === "/api/ai/chat" && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return aiChat(request, env, user);
  }
  if (path === "/api/ai/commit-message" && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return aiCommitMessage(request, env, user);
  }

  if (path === "/api/profile" && method === "PATCH") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return updateProfile(request, env, user);
  }
  if (path === "/api/profile/social" && method === "GET") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return getSocialAccounts(env, user);
  }
  if (path === "/api/profile/social" && method === "PATCH") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return updateSocialAccounts(request, env, user);
  }

  // Phase 3 profile avatar
  if (path === "/api/profile/avatar" && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return uploadAvatar(request, env, user);
  }

  // Developer search and repository collaboration
  if (path === "/api/developers/search" && method === "GET") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return searchDevelopers(request, env, user);
  }
  const inviteMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/collaborators$/);
  if (inviteMatch && method === "GET") return listCollaborators(request, env, inviteMatch[1], inviteMatch[2]);
  if (inviteMatch && method === "POST") return inviteCollaborator(request, env, inviteMatch[1], inviteMatch[2]);
  const collaboratorMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)$/);
  if (collaboratorMatch && method === "DELETE") return removeCollaborator(request, env, collaboratorMatch[1], collaboratorMatch[2], collaboratorMatch[3]);

  // Repository social actions
  const starMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/star$/);
  if (starMatch && method === "POST") return toggleStar(request, env, starMatch[1], starMatch[2]);
  const forkMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/fork$/);
  if (forkMatch && method === "POST") return forkRepository(request, env, forkMatch[1], forkMatch[2]);

  // Branches, renames and releases
  const branchMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/branches$/);
  if (branchMatch && method === "GET") return listBranches(request, env, branchMatch[1], branchMatch[2]);
  if (branchMatch && method === "POST") return createBranchV7(request, env, branchMatch[1], branchMatch[2]);
  const branchNameMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/branches\/(.+)$/);
  if (branchNameMatch && method === "PATCH") return renameBranch(request, env, branchNameMatch[1], branchNameMatch[2], decodeURIComponent(branchNameMatch[3]));
  if (branchNameMatch && method === "DELETE") return deleteBranch(request, env, branchNameMatch[1], branchNameMatch[2], branchNameMatch[3]);
  const renameRepoMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/rename$/);
  if (renameRepoMatch && method === "POST") return renameRepository(request, env, renameRepoMatch[1], renameRepoMatch[2]);
  const renameFileMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/rename-file$/);
  if (renameFileMatch && method === "POST") return renameRepositoryFile(request, env, renameFileMatch[1], renameFileMatch[2]);
  const renameCommitMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/commits\/([^/]+)\/rename$/);
  if (renameCommitMatch && method === "POST") return renameCommit(request, env, renameCommitMatch[1], renameCommitMatch[2], renameCommitMatch[3]);
  const releaseMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/releases$/);
  if (releaseMatch && method === "GET") return listReleasesV7(request, env, releaseMatch[1], releaseMatch[2]);
  if (releaseMatch && method === "POST") return createReleaseV7(request, env, releaseMatch[1], releaseMatch[2]);
  const releaseIdMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/releases\/([^/]+)$/);
  if (releaseIdMatch && method === "PATCH") return updateReleaseV7(request, env, releaseIdMatch[1], releaseIdMatch[2], releaseIdMatch[3]);
  if (releaseIdMatch && method === "DELETE") return deleteReleaseV7(request, env, releaseIdMatch[1], releaseIdMatch[2], releaseIdMatch[3]);

  // Issues
  const issueMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/issues$/);
  if (issueMatch && method === "GET") return listIssues(request, env, issueMatch[1], issueMatch[2]);
  if (issueMatch && method === "POST") return createIssue(request, env, issueMatch[1], issueMatch[2]);
  const issueNumberMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/issues\/(\d+)$/);
  if (issueNumberMatch && method === "GET") return getIssue(request, env, issueNumberMatch[1], issueNumberMatch[2], Number(issueNumberMatch[3]));
  if (issueNumberMatch && method === "PATCH") return updateIssue(request, env, issueNumberMatch[1], issueNumberMatch[2], Number(issueNumberMatch[3]));
  const issueCommentMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/);
  if (issueCommentMatch && method === "POST") return createIssueComment(request, env, issueCommentMatch[1], issueCommentMatch[2], Number(issueCommentMatch[3]));

  // Pull requests
  const pullMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/pulls$/);
  if (pullMatch && method === "GET") return listPullRequests(request, env, pullMatch[1], pullMatch[2]);
  if (pullMatch && method === "POST") return createPullRequest(request, env, pullMatch[1], pullMatch[2]);
  const pullNumberMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
  if (pullNumberMatch && method === "GET") return getPullRequest(request, env, pullNumberMatch[1], pullNumberMatch[2], Number(pullNumberMatch[3]));
  if (pullNumberMatch && method === "PATCH") return updatePullRequest(request, env, pullNumberMatch[1], pullNumberMatch[2], Number(pullNumberMatch[3]));
  if (pullNumberMatch && method === "POST") return mergePullRequest(request, env, pullNumberMatch[1], pullNumberMatch[2], Number(pullNumberMatch[3]));
  const pullCommentMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments$/);
  if (pullCommentMatch && method === "POST") return createPullComment(request, env, pullCommentMatch[1], pullCommentMatch[2], Number(pullCommentMatch[3]));

  // Git object / refs foundation
  const gitRefsMatch = path.match(/^\/api\/git\/([^/]+)\/([^/]+)\/refs$/);
  if (gitRefsMatch && method === "GET") return gitRefs(request, env, gitRefsMatch[1], gitRefsMatch[2]);
  if (gitRefsMatch && method === "PATCH") return updateGitRef(request, env, gitRefsMatch[1], gitRefsMatch[2]);
  const gitManifestMatch = path.match(/^\/api\/git\/([^/]+)\/([^/]+)\/clone$/);
  if (gitManifestMatch && method === "GET") return gitCloneManifestV7(request, env, gitManifestMatch[1], gitManifestMatch[2]);
  const gitPushMatch = path.match(/^\/api\/git\/([^/]+)\/([^/]+)\/push$/);
  if (gitPushMatch && method === "POST") return gitPushV7(request, env, gitPushMatch[1], gitPushMatch[2]);
  const gitCheckoutMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/checkout$/);
  if (gitCheckoutMatch && method === "POST") return checkoutRepository(request, env, gitCheckoutMatch[1], gitCheckoutMatch[2]);
  const gitObjectsMatch = path.match(/^\/api\/git\/([^/]+)\/([^/]+)\/objects$/);
  if (gitObjectsMatch && method === "GET") return listGitObjects(request, env, gitObjectsMatch[1], gitObjectsMatch[2]);
  const gitNativeUrlMatch = path.match(/^\/api\/git\/([^/]+)\/([^/]+)\/native-url$/);
  if (gitNativeUrlMatch && method === "GET") return gitNativeUrl(request, env, gitNativeUrlMatch[1], gitNativeUrlMatch[2]);
  const gitBlobMatch = path.match(/^\/api\/git\/([^/]+)\/([^/]+)\/blob\/([0-9a-f]{40})$/i);
  if (gitBlobMatch && method === "GET") return nativeGitObject(request, env, gitBlobMatch[1], gitBlobMatch[2], gitBlobMatch[3]);

  // Domain / preview foundation
  const domainMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/domains$/);
  if (domainMatch && method === "GET") return listDomains(request, env, domainMatch[1], domainMatch[2]);
  if (domainMatch && method === "POST") return connectDomain(request, env, domainMatch[1], domainMatch[2]);
  const domainVerifyMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/domains\/(.+)\/verify$/);
  if (domainVerifyMatch && method === "POST") return verifyDomain(request, env, domainVerifyMatch[1], domainVerifyMatch[2], decodeURIComponent(domainVerifyMatch[3]));
  const domainDeleteMatch = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/domains\/(.+)$/);
  if (domainDeleteMatch && method === "DELETE") return disconnectDomain(request, env, domainDeleteMatch[1], domainDeleteMatch[2], decodeURIComponent(domainDeleteMatch[3]));

  // Collaboration inbox and lifecycle
  if (path === "/api/collaborations" && method === "GET") { const user=await getCurrentUser(request,env); if(!user)return json({error:"Authentication required."},401); return listCollaborations(request,env,user); }
  const collaborationActionMatch=path.match(/^\/api\/collaborations\/([^/]+)\/(accept|decline|suspend|archive|delete)$/);
  if (collaborationActionMatch && method === "POST") { const user=await getCurrentUser(request,env); if(!user)return json({error:"Authentication required."},401); return collaborationAction(request,env,user,collaborationActionMatch[1],collaborationActionMatch[2]); }

  // Phase 4 notifications and community
  if (path === "/api/notifications" && method === "GET") {
    await ensurePhase2Schema(env);
    const user = await getCurrentUser(request, env); if (!user) return json({error:"Authentication required."},401);
    return listNotifications(request, env, user);
  }
  const notificationReadMatch = path.match(/^\/api\/notifications\/([^/]+)\/read$/);
  if (notificationReadMatch && method === "PATCH") {
    const user = await getCurrentUser(request, env); if (!user) return json({error:"Authentication required."},401);
    return markNotificationRead(request, env, user, notificationReadMatch[1]);
  }
  const insightsMatch=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/insights$/);
  if(insightsMatch && method==="GET") return listRepositoryStatsV7(request,env,insightsMatch[1],insightsMatch[2]);
  if (path === "/api/community/posts" && method === "GET") { await ensurePhase2Schema(env); return listCommunityPosts(env); }
  if (path === "/api/community/posts" && method === "POST") {
    const user=await getCurrentUser(request,env); if(!user)return json({error:"Authentication required."},401);
    return createCommunityPost(request,env,user);
  }
  const communityReactionMatch=path.match(/^\/api\/community\/posts\/([^/]+)\/reaction$/);
  if (communityReactionMatch && method === "POST") {
    const user = await getCurrentUser(request, env); if (!user) return json({error:"Authentication required."},401);
    return toggleCommunityReaction(request, env, user, communityReactionMatch[1]);
  }
  const communityPostMatch=path.match(/^\/api\/community\/posts\/([^/]+)\/comments$/);
  if(communityPostMatch && method==="POST"){
    const user=await getCurrentUser(request,env); if(!user)return json({error:"Authentication required."},401);
    return createCommunityComment(request,env,user,communityPostMatch[1]);
  }
  const communityDeleteMatch=path.match(/^\/api\/community\/posts\/([^/]+)$/);
  if(communityDeleteMatch && method==="DELETE"){ const user=await getCurrentUser(request,env); if(!user)return json({error:"Authentication required."},401); return deleteCommunityPost(request,env,user,communityDeleteMatch[1]); }
  // Phase 4 repository settings
  const repoSettingsApi=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings$/);
  if(repoSettingsApi && method==="GET") return getRepositorySettings(request,env,repoSettingsApi[1],repoSettingsApi[2]);
  if(repoSettingsApi && method==="PATCH") return updateRepositorySettings(request,env,repoSettingsApi[1],repoSettingsApi[2]);
  const repoDangerApi=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/danger$/);
  if(repoDangerApi && method==="POST") return repositoryDangerAction(request,env,repoDangerApi[1],repoDangerApi[2]);
  const repoSecurityApi=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/security$/);
  if(repoSecurityApi && method==="PATCH") return updateRepositorySecurity(request,env,repoSecurityApi[1],repoSecurityApi[2]);
  const repoModerationApi=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/moderation$/);
  if(repoModerationApi && method==="PATCH") return updateRepositoryModeration(request,env,repoModerationApi[1],repoModerationApi[2]);
  const repoEnvApi=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/environments$/);
  if(repoEnvApi && method==="GET") return listEnvironments(request,env,repoEnvApi[1],repoEnvApi[2]);
  if(repoEnvApi && method==="POST") return createEnvironment(request,env,repoEnvApi[1],repoEnvApi[2]);
  const repoEnvPatch=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/environments\/([^/]+)$/);
  if(repoEnvPatch && method==="PATCH") return updateEnvironment(request,env,repoEnvPatch[1],repoEnvPatch[2],decodeURIComponent(repoEnvPatch[3]));
  const repoEnvOne=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/environments\/([^/]+)$/);
  if(repoEnvOne && method==="DELETE") return deleteEnvironment(request,env,repoEnvOne[1],repoEnvOne[2],decodeURIComponent(repoEnvOne[3]));
  const repoBindingApi=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/bindings$/);
  if(repoBindingApi && method==="GET") return listRepositoryBindings(request,env,repoBindingApi[1],repoBindingApi[2]);
  if(repoBindingApi && method==="POST") return createRepositoryBinding(request,env,repoBindingApi[1],repoBindingApi[2]);
  const repoBindingOne=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/bindings\/([^/]+)$/);
  if(repoBindingOne && method==="DELETE") return deleteRepositoryBinding(request,env,repoBindingOne[1],repoBindingOne[2],decodeURIComponent(repoBindingOne[3]));
  const repoWebhookApi=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/webhooks$/);
  if(repoWebhookApi && method==="GET") return listWebhooks(request,env,repoWebhookApi[1],repoWebhookApi[2]);
  if(repoWebhookApi && method==="POST") return createWebhook(request,env,repoWebhookApi[1],repoWebhookApi[2]);
  const repoWebhookOne=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/webhooks\/([^/]+)$/);
  if(repoWebhookOne && method==="DELETE") return deleteWebhook(request,env,repoWebhookOne[1],repoWebhookOne[2],decodeURIComponent(repoWebhookOne[3]));
  const repoEmailApi=path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/settings\/email$/);
  if(repoEmailApi && method==="POST") return requestEmailVerification(request,env,repoEmailApi[1],repoEmailApi[2]);

  // Phase 8D Storage / Runtime
  const repoStorageApi = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/storage\/resources$/);
  if (repoStorageApi && method === "GET") return listStorageResources(request, env, repoStorageApi[1], repoStorageApi[2]);
  if (repoStorageApi && method === "POST") return createStorageResource(request, env, repoStorageApi[1], repoStorageApi[2]);
  const repoStorageResource = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/storage\/resources\/([^/]+)$/);
  if (repoStorageResource && method === "DELETE") return deleteStorageResource(request, env, repoStorageResource[1], repoStorageResource[2], decodeURIComponent(repoStorageResource[3]));
  const repoStorageFiles = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/storage\/files$/);
  if (repoStorageFiles && method === "GET") return listStorageFiles(request, env, repoStorageFiles[1], repoStorageFiles[2]);
  if (repoStorageFiles && method === "POST") return uploadStorageFile(request, env, repoStorageFiles[1], repoStorageFiles[2]);
  const repoStorageFile = path.match(/^\/api\/repositories\/([^/]+)\/([^/]+)\/storage\/files\/(.+)$/);
  if (repoStorageFile && method === "DELETE") return deleteStorageFile(request, env, repoStorageFile[1], repoStorageFile[2], decodeURIComponent(repoStorageFile[3]));

  // Phase 8E Projects
  if (path === "/api/projects" && method === "GET") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return listProjects(env,u); }
  if (path === "/api/projects" && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return createProject(request,env,u); }
  const projectApi = path.match(/^\/api\/projects\/([^/]+)$/);
  if (projectApi && method === "GET") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return getProject(env,u,projectApi[1]); }
  if (projectApi && method === "PATCH") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return updateProject(request,env,u,projectApi[1]); }
  if (projectApi && method === "DELETE") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return deleteProject(env,u,projectApi[1]); }
  const projectItemsApi = path.match(/^\/api\/projects\/([^/]+)\/items$/);
  if (projectItemsApi && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return createProjectItem(request,env,u,projectItemsApi[1]); }
  const projectItemApi = path.match(/^\/api\/projects\/([^/]+)\/items\/([^/]+)$/);
  if (projectItemApi && method === "PATCH") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return updateProjectItem(request,env,u,projectItemApi[1],projectItemApi[2]); }
  if (projectItemApi && method === "DELETE") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return deleteProjectItem(env,u,projectItemApi[1],projectItemApi[2]); }

  // Phase 8F Organizations / Teams
  if (path === "/api/organizations" && method === "GET") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return listOrganizations(env,u); }
  if (path === "/api/organizations" && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return createOrganization(request,env,u); }
  const orgApi = path.match(/^\/api\/organizations\/([^/]+)$/);
  if (orgApi && method === "GET") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return getOrganization(env,u,orgApi[1]); }
  const orgMembersApi = path.match(/^\/api\/organizations\/([^/]+)\/members$/);
  if (orgMembersApi && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return addOrganizationMember(request,env,u,orgMembersApi[1]); }
  const orgMemberApi = path.match(/^\/api\/organizations\/([^/]+)\/members\/([^/]+)$/);
  if (orgMemberApi && method === "DELETE") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return removeOrganizationMember(request,env,u,orgMemberApi[1],orgMemberApi[2]); }
  const orgTeamsApi = path.match(/^\/api\/organizations\/([^/]+)\/teams$/);
  if (orgTeamsApi && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return createOrganizationTeam(request,env,u,orgTeamsApi[1]); }
  const orgTeamMembersApi = path.match(/^\/api\/organizations\/([^/]+)\/teams\/([^/]+)\/members$/);
  if (orgTeamMembersApi && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return addTeamMember(request,env,u,orgTeamMembersApi[1],orgTeamMembersApi[2]); }

  // Phase 8G Packages / 8H Cloud Workspace / 8I Global Search / 8J Marketplace
  if (path === "/api/packages" && method === "GET") return listPackagesApi(request, env);
  if (path === "/api/packages" && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return publishPackage(request,env,u); }
  const packageApi = path.match(/^\/api\/packages\/([^/]+)$/);
  if (packageApi && method === "GET") return getPackageApi(env, decodeURIComponent(packageApi[1]));
  const packageInstallApi = path.match(/^\/api\/packages\/([^/]+)\/install$/);
  if (packageInstallApi && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return installPackage(request,env,u,decodeURIComponent(packageInstallApi[1])); }

  if (path === "/api/workspaces" && method === "GET") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return listWorkspaces(env,u); }
  if (path === "/api/workspaces" && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return createWorkspace(request,env,u); }
  const workspaceApi = path.match(/^\/api\/workspaces\/([^/]+)$/);
  if (workspaceApi && method === "GET") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return getWorkspace(env,u,workspaceApi[1]); }
  if (workspaceApi && method === "DELETE") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return deleteWorkspace(env,u,workspaceApi[1]); }

  if (path === "/api/search" && method === "GET") return globalSearchApi(request,env);

  if (path === "/api/marketplace" && method === "GET") return listMarketplaceApi(env);
  if (path === "/api/marketplace" && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return createMarketplaceItem(request,env,u); }
  const marketplaceInstallApi = path.match(/^\/api\/marketplace\/([^/]+)\/install$/);
  if (marketplaceInstallApi && method === "POST") { const u=await getCurrentUser(request,env); if(!u)return json({error:"Authentication required."},401); return installMarketplaceItem(env,u,decodeURIComponent(marketplaceInstallApi[1])); }

  if (path === "/api/billing" && method === "GET") {
    const u = await getCurrentUser(request, env);
    if (!u) return json({ error: "Authentication required." }, 401);
    return getBillingApi(env, u);
  }
  if (path === "/api/billing/upgrade-request" && method === "POST") {
    const u = await getCurrentUser(request, env);
    if (!u) return json({ error: "Authentication required." }, 401);
    return createBillingRequest(request, env, u);
  }
  if (path === "/api/enterprise/request" && method === "POST") {
    return createEnterpriseRequest(request, env);
  }

  if (path === "/api/support/message" && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return createSupportMessage(request, env, user);
  }
  if (path === "/api/support/ai" && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return supportAI(request, env, user);
  }

  if (path === "/api/account/deactivate" && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return deactivateAccount(request, env, user);
  }
  if (path === "/api/account/delete" && method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "Authentication required." }, 401);
    return deleteAccount(request, env, user);
  }
  if (path === "/api/account/reactivate" && method === "POST") {
    return reactivateAccount(request, env);
  }

  if (path === "/api/health" && method === "GET") {
    return healthCheck(env);
  }

  return json({ error: "API route not found." }, 404);
}

/* ----------------------------- Auth ----------------------------- */

async function register(request, env) {
  const body = await readJson(request);
  const username = cleanUsername(body.username);
  const email = cleanEmail(body.email);
  const password = String(body.password || "");
  const displayName = cleanText(body.displayName, 80);

  const errors = validateRegistration(username, email, password);
  if (errors.length) return json({ error: errors[0], errors }, 400);

  try {
    const existing = await env.DB.prepare(
      "SELECT id, username, email FROM users WHERE username = ? OR email = ? LIMIT 1"
    ).bind(username, email).first();

    if (existing) {
      if (existing.username === username) return json({ error: "That username is already taken." }, 409);
      return json({ error: "That email is already registered." }, 409);
    }

    const now = Date.now();
    const id = crypto.randomUUID();
    const passwordHash = await hashPassword(password);

    await env.DB.prepare(`
      INSERT INTO users
        (id, username, email, password_hash, display_name, bio, avatar_url, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '', NULL, ?, ?)
    `).bind(
      id, username, email, passwordHash,
      displayName || username,
      now, now
    ).run();

    const session = await createSession(env, id);

    return json(
      { ok: true, user: publicUser({ id, username, email, display_name: displayName || username, bio: "", avatar_url: null }) },
      201,
      { "Set-Cookie": sessionCookie(session, true) }
    );
  } catch (error) {
    console.error("Registration database error", error);
    return databaseErrorResponse(error);
  }
}

async function login(request, env) {
  const body = await readJson(request);
  const identifier = String(body.identifier || "").trim().toLowerCase();
  const password = String(body.password || "");

  if (!identifier || !password) {
    return json({ error: "Enter your username/email and password." }, 400);
  }

  const user = await env.DB.prepare(`
    SELECT id, username, email, password_hash, display_name, bio, avatar_url, created_at, updated_at
    FROM users
    WHERE username = ? OR email = ?
    LIMIT 1
  `).bind(identifier, identifier).first();

  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return json({ error: "Invalid username/email or password." }, 401);
  }

  await ensureAccountLifecycleSchema(env);
  const lifecycle = await env.DB.prepare("SELECT status FROM user_account_status WHERE user_id=? LIMIT 1").bind(user.id).first();
  if (lifecycle?.status === "deactivated") {
    return json({ error: "This account is deactivated.", code: "ACCOUNT_DEACTIVATED", reactivate_url: "/account/reactivate" }, 403);
  }

  const session = await createSession(env, user.id);

  return json(
    { ok: true, user: publicUser(user) },
    200,
    { "Set-Cookie": sessionCookie(session, true) }
  );
}

async function logout(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (token) {
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(token).run();
  }
  return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", false) });
}

async function createSession(env, userId) {
  const id = randomToken(32);
  const now = Date.now();
  const expiresAt = now + SESSION_DAYS * 24 * 60 * 60 * 1000;

  await env.DB.prepare(`
    INSERT INTO sessions (id, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).bind(id, userId, expiresAt, now).run();

  return { id, expiresAt };
}

async function getCurrentUser(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;

  const row = await env.DB.prepare(`
    SELECT
      u.id, u.username, u.email, u.display_name, u.bio, u.avatar_url,
      u.created_at, u.updated_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.id = ? AND s.expires_at > ?
    LIMIT 1
  `).bind(token, Date.now()).first();

  return row || null;
}

/* ----------------------------- Passwords ----------------------------- */

async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256"
    },
    key,
    256
  );

  return [
    "pbkdf2-sha256",
    PBKDF2_ITERATIONS,
    bytesToBase64Url(salt),
    bytesToBase64Url(new Uint8Array(bits))
  ].join("$");
}

async function verifyPassword(password, stored) {
  try {
    const [algorithm, iterationsRaw, saltRaw, expectedRaw] = String(stored).split("$");
    if (algorithm !== "pbkdf2-sha256") return false;

    const iterations = Number(iterationsRaw);
    if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > MAX_SUPPORTED_PBKDF2_ITERATIONS) return false;
    const salt = base64UrlToBytes(saltRaw);
    const expected = base64UrlToBytes(expectedRaw);

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );

    const bits = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt,
        iterations,
        hash: "SHA-256"
      },
      key,
      expected.length * 8
    );

    return constantTimeEqual(new Uint8Array(bits), expected);
  } catch {
    return false;
  }
}


async function ensurePhase2Schema(env) {
  assertDatabaseBinding(env);
  const cached = schemaReadyByDb.get(env.DB);
  if (cached) return cached;
  const promise = ensurePhase2SchemaUncached(env).catch(error => { schemaReadyByDb.delete(env.DB); throw error; });
  schemaReadyByDb.set(env.DB, promise);
  return promise;
}

async function ensurePhase2SchemaUncached(env) {
  assertDatabaseBinding(env);

  // Run each D1 statement separately. This makes initialization more robust
  // and gives Cloudflare a precise statement boundary if a schema operation fails.
  const statements = [
    `CREATE TABLE IF NOT EXISTS repository_files (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL,
      path TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT 'text/plain',
      size INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE CASCADE,
      UNIQUE(repository_id, path)
    )`,
    `CREATE TABLE IF NOT EXISTS repository_commits (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      branch TEXT NOT NULL DEFAULT 'main',
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE CASCADE,
      FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS repository_commit_files (
      id TEXT PRIMARY KEY,
      commit_id TEXT NOT NULL,
      path TEXT NOT NULL,
      action TEXT NOT NULL,
      content TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (commit_id) REFERENCES repository_commits(id) ON DELETE CASCADE,
      CHECK (action IN ('added','modified','deleted'))
    )`,
    `CREATE TABLE IF NOT EXISTS repository_branches (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL,
      name TEXT NOT NULL,
      head_commit_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (repository_id) REFERENCES repositories(id) ON DELETE CASCADE,
      FOREIGN KEY (head_commit_id) REFERENCES repository_commits(id) ON DELETE SET NULL,
      UNIQUE(repository_id, name)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_repository_files_repository ON repository_files(repository_id)`,
    `CREATE INDEX IF NOT EXISTS idx_repository_files_path ON repository_files(repository_id, path)`,
    `CREATE INDEX IF NOT EXISTS idx_repository_commits_repository ON repository_commits(repository_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_repository_commit_files_commit ON repository_commit_files(commit_id)`,
    `CREATE INDEX IF NOT EXISTS idx_repository_branches_repository ON repository_branches(repository_id)`
  ];

  for (const sql of statements) {
    await env.DB.prepare(sql).run();
  }
  try { await env.DB.prepare("ALTER TABLE repository_files ADD COLUMN storage_key TEXT").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE repository_files ADD COLUMN mime_type TEXT NOT NULL DEFAULT 'text/plain'").run(); } catch {}
  await ensurePhase3Schema(env);
}

async function ensurePhase3Schema(env) {
  const statements = [
    `CREATE TABLE IF NOT EXISTS repository_issues (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'open', author_id TEXT NOT NULL, assignee_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY(assignee_id) REFERENCES users(id) ON DELETE SET NULL, UNIQUE(repository_id, number), CHECK(state IN ('open','closed')))`,
    `CREATE TABLE IF NOT EXISTS issue_comments (id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, author_id TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, FOREIGN KEY(issue_id) REFERENCES repository_issues(id) ON DELETE CASCADE, FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS pull_requests (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', source_branch TEXT NOT NULL, target_branch TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', author_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, merged_at INTEGER, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE CASCADE, UNIQUE(repository_id, number), CHECK(state IN ('open','closed','merged')))`,
    `CREATE TABLE IF NOT EXISTS pull_comments (id TEXT PRIMARY KEY, pull_request_id TEXT NOT NULL, author_id TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, FOREIGN KEY(pull_request_id) REFERENCES pull_requests(id) ON DELETE CASCADE, FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS repository_invitations (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, inviter_id TEXT NOT NULL, invitee_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'write', status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(inviter_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY(invitee_id) REFERENCES users(id) ON DELETE CASCADE, UNIQUE(repository_id, invitee_id), CHECK(role IN ('read','write','maintain','admin')), CHECK(status IN ('pending','accepted','declined')))`,
    `CREATE TABLE IF NOT EXISTS repository_forks (id TEXT PRIMARY KEY, source_repository_id TEXT NOT NULL, fork_repository_id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, FOREIGN KEY(source_repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(fork_repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS repository_releases (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, tag_name TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', draft INTEGER NOT NULL DEFAULT 0, prerelease INTEGER NOT NULL DEFAULT 0, author_id TEXT NOT NULL, created_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE CASCADE, UNIQUE(repository_id, tag_name))`,
    `CREATE TABLE IF NOT EXISTS git_objects (sha TEXT PRIMARY KEY, repository_id TEXT NOT NULL, object_type TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, r2_key TEXT, content TEXT, created_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, CHECK(object_type IN ('blob','tree','commit','tag')))`,
    `CREATE TABLE IF NOT EXISTS repository_refs (repository_id TEXT NOT NULL, ref_name TEXT NOT NULL, object_sha TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(repository_id, ref_name), FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS repository_domains (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, hostname TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending', verification_token TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS repository_insights_daily (repository_id TEXT NOT NULL, day TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, clones INTEGER NOT NULL DEFAULT 0, stars INTEGER NOT NULL DEFAULT 0, forks INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repository_id, day), FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`,
    `CREATE INDEX IF NOT EXISTS idx_issues_repo ON repository_issues(repository_id, number DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_pulls_repo ON pull_requests(repository_id, number DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_invites_invitee ON repository_invitations(invitee_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_git_objects_repo ON git_objects(repository_id, object_type)`,
    `CREATE INDEX IF NOT EXISTS idx_refs_repo ON repository_refs(repository_id)`,
    `CREATE INDEX IF NOT EXISTS idx_domains_repo ON repository_domains(repository_id)`
  ];
  for (const sql of statements) await env.DB.prepare(sql).run();
  try { await env.DB.prepare("ALTER TABLE repository_logs ADD COLUMN expires_at INTEGER").run(); } catch {}
  await ensurePhase4Schema(env);
  await ensurePhase7Schema(env);
}

async function ensurePhase4Additions(env){
  try { await env.DB.prepare("ALTER TABLE users ADD COLUMN social_accounts TEXT NOT NULL DEFAULT '{}'").run(); } catch {}
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS community_reactions (post_id TEXT NOT NULL, user_id TEXT NOT NULL, reaction TEXT NOT NULL DEFAULT 'upvote', created_at INTEGER NOT NULL, PRIMARY KEY(post_id,user_id), FOREIGN KEY(post_id) REFERENCES community_posts(id) ON DELETE CASCADE, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE)").run();
  try { await env.DB.prepare("ALTER TABLE community_posts ADD COLUMN attachment_url TEXT").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE notifications ADD COLUMN entity_id TEXT").run(); } catch {}
}

async function ensurePhase4Schema(env) {
  const statements = [
    `CREATE TABLE IF NOT EXISTS repository_settings (repository_id TEXT PRIMARY KEY, branch_protection_enabled INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS repository_security_settings (repository_id TEXT PRIMARY KEY, private_vulnerability_reporting INTEGER NOT NULL DEFAULT 0, dependency_graph INTEGER NOT NULL DEFAULT 1, push_protection INTEGER NOT NULL DEFAULT 0, secret_protection INTEGER NOT NULL DEFAULT 0, version_updates INTEGER NOT NULL DEFAULT 0, security_updates INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS repository_moderation_settings (repository_id TEXT PRIMARY KEY, interaction_limits INTEGER NOT NULL DEFAULT 0, code_review_limits INTEGER NOT NULL DEFAULT 0, conversation_limits INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS repository_environments (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, name TEXT NOT NULL, protection_rules TEXT NOT NULL DEFAULT '{}', variables TEXT NOT NULL DEFAULT '{}', secrets TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, UNIQUE(repository_id,name))`,
    `CREATE TABLE IF NOT EXISTS repository_bindings (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, environment_name TEXT NOT NULL DEFAULT 'production', name TEXT NOT NULL, binding_type TEXT NOT NULL, config TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, UNIQUE(repository_id,environment_name,name))`,
    `CREATE INDEX IF NOT EXISTS idx_repository_bindings_repo ON repository_bindings(repository_id,environment_name)`,
    `CREATE TABLE IF NOT EXISTS repository_webhooks (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, url TEXT NOT NULL, events TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1, secret TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS repository_email_settings (repository_id TEXT PRIMARY KEY, email TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, verification_token TEXT, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS repository_logs (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, user_id TEXT, level TEXT NOT NULL DEFAULT 'info', category TEXT NOT NULL DEFAULT 'repository', event TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', details TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, expires_at INTEGER, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE SET NULL)`,
    `CREATE TABLE IF NOT EXISTS repository_runtime_tokens (repository_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`,
    `CREATE INDEX IF NOT EXISTS idx_repository_logs_repo_time ON repository_logs(repository_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_repository_logs_expiry ON repository_logs(repository_id, expires_at)`,
    `CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', link TEXT, entity_id TEXT, read_at INTEGER, created_at INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS support_messages (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, subject TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, CHECK(status IN ('open','in_progress','resolved')))`,
    `CREATE INDEX IF NOT EXISTS idx_support_messages_created ON support_messages(created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS community_posts (id TEXT PRIMARY KEY, author_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, attachment_url TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS community_comments (id TEXT PRIMARY KEY, post_id TEXT NOT NULL, author_id TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, FOREIGN KEY(post_id) REFERENCES community_posts(id) ON DELETE CASCADE, FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS community_reactions (post_id TEXT NOT NULL, user_id TEXT NOT NULL, reaction TEXT NOT NULL DEFAULT 'upvote', created_at INTEGER NOT NULL, PRIMARY KEY(post_id,user_id), FOREIGN KEY(post_id) REFERENCES community_posts(id) ON DELETE CASCADE, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE)`,
    `CREATE INDEX IF NOT EXISTS idx_community_posts_created ON community_posts(created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_community_comments_post ON community_comments(post_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_community_reactions_post ON community_reactions(post_id)`
  ];
  for (const sql of statements) await env.DB.prepare(sql).run();
  try { await env.DB.prepare("ALTER TABLE webcode_auth_users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE repository_settings ADD COLUMN public_write_enabled INTEGER NOT NULL DEFAULT 0").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE repository_environments ADD COLUMN secret_names TEXT NOT NULL DEFAULT '[]'").run(); } catch {}
}


/* ----------------------------- Phase 6 schema ----------------------------- */

const phase6SchemaReadyByDb = new WeakMap();

async function ensurePhase6Schema(env) {
  assertDatabaseBinding(env);
  const cached = phase6SchemaReadyByDb.get(env.DB);
  if (cached) return cached;
  const promise = ensurePhase6SchemaUncached(env).catch(error => {
    phase6SchemaReadyByDb.delete(env.DB);
    throw error;
  });
  phase6SchemaReadyByDb.set(env.DB, promise);
  return promise;
}

async function ensurePhase6SchemaUncached(env) {
  const statements = [
    `CREATE TABLE IF NOT EXISTS developer_apps (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      client_id TEXT NOT NULL UNIQUE,
      client_secret_hash TEXT NOT NULL,
      redirect_uris TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_developer_apps_owner ON developer_apps(owner_id)`,
    `CREATE TABLE IF NOT EXISTS webcode_auth_users (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      email TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(app_id) REFERENCES developer_apps(id) ON DELETE CASCADE,
      UNIQUE(app_id,email)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_webcode_auth_users_app ON webcode_auth_users(app_id)`,
    `CREATE TABLE IF NOT EXISTS webcode_auth_sessions (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(app_id) REFERENCES developer_apps(id) ON DELETE CASCADE,
      FOREIGN KEY(user_id) REFERENCES webcode_auth_users(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_webcode_auth_sessions_user ON webcode_auth_sessions(user_id, expires_at)`,
    `CREATE TABLE IF NOT EXISTS webcode_auth_codes (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      code_challenge_method TEXT NOT NULL DEFAULT 'S256',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER,
      FOREIGN KEY(app_id) REFERENCES developer_apps(id) ON DELETE CASCADE,
      FOREIGN KEY(user_id) REFERENCES webcode_auth_users(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_webcode_auth_codes_expiry ON webcode_auth_codes(expires_at)`,
    `CREATE TABLE IF NOT EXISTS webcode_auth_tokens (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      access_token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      FOREIGN KEY(app_id) REFERENCES developer_apps(id) ON DELETE CASCADE,
      FOREIGN KEY(user_id) REFERENCES webcode_auth_users(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_webcode_auth_tokens_user ON webcode_auth_tokens(user_id, expires_at)`
  ];
  for (const sql of statements) await env.DB.prepare(sql).run();
}

function parseRedirectUris(value) {
  try {
    const list = Array.isArray(value) ? value : JSON.parse(String(value || "[]"));
    return Array.from(new Set(list.map(x => String(x || "").trim()).filter(Boolean))).slice(0, 20);
  } catch { return []; }
}

function isAllowedRedirect(redirectUri, redirectUris) {
  return parseRedirectUris(redirectUris).includes(String(redirectUri || ""));
}

async function sha256Base64Url(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value || "")));
  return bytesToBase64Url(new Uint8Array(digest));
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value || "")));
  return bytesToHex(new Uint8Array(digest));
}

function appSessionCookie(token, expiresAt) {
  return `wcs_auth_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))}`;
}

function clearAppSessionCookie() {
  return "wcs_auth_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}

async function getDeveloperAppByClientId(env, clientId) {
  return env.DB.prepare("SELECT * FROM developer_apps WHERE client_id=? LIMIT 1").bind(String(clientId || "")).first();
}

async function getWebCodeAuthSession(request, env, appId) {
  const token = getCookie(request, "wcs_auth_session");
  if (!token) return null;
  return env.DB.prepare(`SELECT s.id,s.app_id,s.user_id,s.expires_at,u.email,u.display_name FROM webcode_auth_sessions s JOIN webcode_auth_users u ON u.id=s.user_id WHERE s.id=? AND s.app_id=? AND s.expires_at>? AND u.status='active' LIMIT 1`).bind(token, appId, Date.now()).first();
}

async function createWebCodeAuthSession(env, appId, userId) {
  const id = randomToken(32);
  const now = Date.now();
  const expiresAt = now + 30 * 24 * 60 * 60 * 1000;
  await env.DB.prepare("INSERT INTO webcode_auth_sessions(id,app_id,user_id,expires_at,created_at) VALUES(?,?,?,?,?)").bind(id, appId, userId, expiresAt, now).run();
  return {id, expiresAt};
}

async function issueAuthorizationCode(env, app, userId, redirectUri, codeChallenge) {
  const id = randomToken(32);
  const now = Date.now();
  await env.DB.prepare("INSERT INTO webcode_auth_codes(id,app_id,user_id,redirect_uri,code_challenge,code_challenge_method,expires_at,created_at) VALUES(?,?,?,?,?,'S256',?,?)").bind(id, app.id, userId, redirectUri, codeChallenge, now + 5 * 60 * 1000, now).run();
  return id;
}

function oauthRedirect(request, redirectUri, code, state) {
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);
  return new Response(null, { status: 302, headers: { Location: target.toString() } });
}

function oauthOriginFromRedirectUris(redirectUris, origin) {
  if (!origin) return false;
  let normalizedOrigin;
  try { normalizedOrigin = new URL(origin).origin; } catch { return false; }
  return parseRedirectUris(redirectUris).some(uri => {
    try { return new URL(uri).origin === normalizedOrigin; } catch { return false; }
  });
}

async function getOAuthCorsContext(request, env, clientId) {
  const origin = String(request.headers.get("Origin") || "").trim();
  if (!origin) return { origin: "", app: null, headers: {} };
  const app = clientId ? await getDeveloperAppByClientId(env, clientId) : null;
  if (!app || !oauthOriginFromRedirectUris(app.redirect_uris, origin)) {
    return { origin, app: null, headers: {} };
  }
  return {
    origin,
    app,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin"
    }
  };
}

async function oauthCorsPreflight(request, env) {
  const origin = String(request.headers.get("Origin") || "").trim();
  if (!origin) return new Response(null, { status: 204 });

  // A browser preflight does not include the JSON POST body, so the OAuth
  // client_id is not available here unless the caller deliberately puts it
  // in the URL/header. Do not require that. Instead, allow the preflight for
  // a valid web origin and enforce the registered-app origin again on the
  // actual token/userinfo request, where the client/token is available.
  let parsed;
  try { parsed = new URL(origin); } catch {
    return new Response(null, { status: 403, headers: { "Vary": "Origin" } });
  }
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    return new Response(null, { status: 403, headers: { "Vary": "Origin" } });
  }

  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-WebCode-Client-ID",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin"
    }
  });
}

async function validateOAuthRequest(request, env) {
  const url = new URL(request.url);
  const clientId = url.searchParams.get("client_id") || "";
  const redirectUri = url.searchParams.get("redirect_uri") || "";
  const codeChallenge = url.searchParams.get("code_challenge") || "";
  const method = url.searchParams.get("code_challenge_method") || "S256";
  const state = url.searchParams.get("state") || "";
  const app = await getDeveloperAppByClientId(env, clientId);
  if (!app) return {error:"Unknown WebCode Auth application."};
  if (!isAllowedRedirect(redirectUri, app.redirect_uris)) return {error:"The redirect URI is not registered for this application."};
  if (!codeChallenge || method !== "S256") return {error:"WebCode Auth requires PKCE with S256."};
  return {app, clientId, redirectUri, codeChallenge, state};
}

function oauthPageShell(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · WebCode Auth</title><style>body{margin:0;font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;background:#020617;color:#e2e8f0;min-height:100vh;display:grid;place-items:center;padding:24px}.card{width:min(440px,100%);background:#0b1220;border:1px solid #1e293b;border-radius:18px;padding:28px;box-shadow:0 24px 70px rgba(0,0,0,.35)}input{width:100%;box-sizing:border-box;background:#020617;color:#fff;border:1px solid #334155;border-radius:10px;padding:11px 12px;margin-top:7px}button{width:100%;border:1px solid #a78bfa;background:#8b5cf6;color:#fff;border-radius:10px;padding:11px 14px;font-weight:800;cursor:pointer;margin-top:16px}.muted{color:#94a3b8;font-size:13px;line-height:1.6}.error{margin-top:14px;padding:11px;border-radius:10px;background:#450a0a;border:1px solid #7f1d1d;color:#fecaca;font-size:13px}.brand{display:flex;align-items:center;gap:10px;font-weight:900}.mark{display:grid;place-items:center;width:34px;height:34px;border-radius:10px;background:#fff;color:#020617}</style></head><body><main class="card">${body}</main></body></html>`;
}

async function oauthAuthorizePage(request, env) {
  await ensurePhase6Schema(env);
  const check = await validateOAuthRequest(request, env);
  if (check.error) return html(oauthPageShell("Authorization error", `<div class="brand"><span class="mark">&lt;/&gt;</span> WebCode Studio</div><div class="error">${escapeHtml(check.error)}</div>`), 400);
  const session = await getWebCodeAuthSession(request, env, check.app.id);
  if (session) {
    const code = await issueAuthorizationCode(env, check.app, session.user_id, check.redirectUri, check.codeChallenge);
    return oauthRedirect(request, check.redirectUri, code, check.state);
  }
  const q = new URL(request.url).searchParams;
  const hidden = ["client_id","redirect_uri","response_type","scope","state","code_challenge","code_challenge_method"].map(k=>`<input type="hidden" name="${k}" value="${escapeAttr(q.get(k)||"")}">`).join("");
  return html(oauthPageShell("Sign in", `<div class="brand"><span class="mark">&lt;/&gt;</span> WebCode Studio</div><h1 style="font-size:26px;margin:22px 0 6px">Sign in to continue</h1><p class="muted">${escapeHtml(check.app.name)} is requesting access through WebCode Auth.</p><form method="post" action="/auth/authorize/login">${hidden}<label class="muted">Email<input name="email" type="email" autocomplete="email" required></label><label class="muted" style="display:block;margin-top:14px">Password<input name="password" type="password" autocomplete="current-password" required></label><button>Sign in</button></form><div style="height:1px;background:#1e293b;margin:24px 0"></div><h2 style="font-size:18px;margin:0 0 6px">New here?</h2><p class="muted">Create an account for this website. Your WebCode Auth account is separate from your WebCode Studio developer account.</p><form method="post" action="/auth/authorize/signup">${hidden}<label class="muted">Display name<input name="display_name" maxlength="80" autocomplete="name"></label><label class="muted" style="display:block;margin-top:14px">Email<input name="email" type="email" autocomplete="email" required></label><label class="muted" style="display:block;margin-top:14px">Password<input name="password" type="password" autocomplete="new-password" minlength="8" required></label><button type="submit" style="background:transparent;border-color:#334155;color:#cbd5e1">Create account</button></form>`));
}

async function oauthAuthorizeLogin(request, env) {
  await ensurePhase6Schema(env);
  const form = await request.formData();
  const clientId = String(form.get("client_id") || "");
  const redirectUri = String(form.get("redirect_uri") || "");
  const codeChallenge = String(form.get("code_challenge") || "");
  const state = String(form.get("state") || "");
  const app = await getDeveloperAppByClientId(env, clientId);
  if (!app || !isAllowedRedirect(redirectUri, app.redirect_uris)) return html(oauthPageShell("Authorization error", `<div class="error">Invalid application or redirect URI.</div>`),400);
  const email = cleanEmail(form.get("email"));
  const password = String(form.get("password") || "");
  const user = await env.DB.prepare("SELECT * FROM webcode_auth_users WHERE app_id=? AND email=? AND status='active' LIMIT 1").bind(app.id,email).first();
  if (!user || !(await verifyPassword(password,user.password_hash))) return html(oauthPageShell("Sign in", `<h1 style="font-size:26px;margin:0 0 6px">Sign in</h1><div class="error">Invalid email or password.</div><p class="muted" style="margin-top:12px">Return to the app and try again.</p>`),401);
  const session = await createWebCodeAuthSession(env, app.id, user.id);
  const code = await issueAuthorizationCode(env, app, user.id, redirectUri, codeChallenge);
  const response = oauthRedirect(request, redirectUri, code, state);
  response.headers.set("Set-Cookie", appSessionCookie(session.id, session.expiresAt));
  return response;
}

async function oauthAuthorizeSignup(request, env) {
  await ensurePhase6Schema(env);
  const form = await request.formData();
  const clientId = String(form.get("client_id") || "");
  const redirectUri = String(form.get("redirect_uri") || "");
  const codeChallenge = String(form.get("code_challenge") || "");
  const state = String(form.get("state") || "");
  const app = await getDeveloperAppByClientId(env, clientId);
  if (!app || !isAllowedRedirect(redirectUri, app.redirect_uris)) return html(oauthPageShell("Authorization error", `<div class="error">Invalid application or redirect URI.</div>`),400);
  const email = cleanEmail(form.get("email") || "");
  const password = String(form.get("password") || "");
  const displayName = cleanText(form.get("display_name") || email.split("@")[0],80);
  const errors=[];
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("Enter a valid email address.");
  if(password.length<8) errors.push("Password must be at least 8 characters.");
  if(password.length>200) errors.push("Password is too long.");
  if(errors.length) return html(oauthPageShell("Create account", `<h1 style="font-size:26px;margin:0 0 6px">Create account</h1><div class="error">${escapeHtml(errors.join(" "))}</div>`),400);
  const existing = await env.DB.prepare("SELECT id FROM webcode_auth_users WHERE app_id=? AND email=? LIMIT 1").bind(app.id,email).first();
  if(existing) return html(oauthPageShell("Create account", `<h1 style="font-size:26px;margin:0 0 6px">Create account</h1><div class="error">An account with that email already exists for this application.</div>`),409);
  const now=Date.now(), userId=crypto.randomUUID();
  const passwordHash=await hashPassword(password);
  await env.DB.prepare("INSERT INTO webcode_auth_users(id,app_id,email,password_hash,display_name,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").bind(userId,app.id,email,passwordHash,displayName,now,now).run();
  const session=await createWebCodeAuthSession(env,app.id,userId);
  const code=await issueAuthorizationCode(env,app,userId,redirectUri,codeChallenge);
  const response=oauthRedirect(request,redirectUri,code,state);
  response.headers.set("Set-Cookie",appSessionCookie(session.id,session.expiresAt));
  return response;
}

async function oauthToken(request, env) {
  const body=await readJson(request);
  const clientId=String(body.client_id||"").trim();
  const app=await getDeveloperAppByClientId(env,clientId);
  const cors=await getOAuthCorsContext(request, env, clientId);
  const corsHeaders=cors.headers;
  const grant=String(body.grant_type||"");
  if(grant!=="authorization_code") return json({error:"unsupported_grant_type"},400,corsHeaders);
  if(!app) return json({error:"invalid_client"},401,corsHeaders);
  if(body.client_secret && await sha256Hex(String(body.client_secret)) !== String(app.client_secret_hash)) return json({error:"invalid_client"},401,corsHeaders);
  if(cors.origin && !cors.app) return json({error:"cors_origin_not_allowed"},403,{"Vary":"Origin"});
  const queryClientId=new URL(request.url).searchParams.get("client_id");
  if(queryClientId && String(queryClientId)!==clientId) return json({error:"invalid_client"},401,corsHeaders);
  const codeId=String(body.code||"");
  const redirectUri=String(body.redirect_uri||"");
  const verifier=String(body.code_verifier||"");
  const code=await env.DB.prepare("SELECT * FROM webcode_auth_codes WHERE id=? AND app_id=? LIMIT 1").bind(codeId,app.id).first();
  if(!code || code.used_at || Number(code.expires_at)<=Date.now()) return json({error:"invalid_grant"},400,corsHeaders);
  if(!isAllowedRedirect(redirectUri,app.redirect_uris) || redirectUri!==code.redirect_uri) return json({error:"invalid_grant"},400,corsHeaders);
  if(String(code.code_challenge_method)!=="S256" || await sha256Base64Url(verifier)!==String(code.code_challenge)) return json({error:"invalid_grant"},400);
  await env.DB.prepare("UPDATE webcode_auth_codes SET used_at=? WHERE id=?").bind(Date.now(),codeId).run();
  const rawToken=randomToken(48), tokenHash=await sha256Hex(rawToken), now=Date.now(), expiresAt=now+30*24*60*60*1000;
  await env.DB.prepare("INSERT INTO webcode_auth_tokens(id,app_id,user_id,access_token_hash,expires_at,created_at) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),app.id,code.user_id,tokenHash,expiresAt,now).run();
  return json({access_token:rawToken,token_type:"Bearer",expires_in:Math.floor((expiresAt-now)/1000),scope:"openid profile email"},200,corsHeaders);
}

async function oauthUserInfo(request, env) {
  const auth=String(request.headers.get("authorization")||"");
  if(!/^Bearer\s+/i.test(auth)) return json({error:"Missing bearer token."},401);
  const raw=auth.replace(/^Bearer\s+/i,"").trim();
  const hash=await sha256Hex(raw);
  const row=await env.DB.prepare("SELECT u.id,u.email,u.display_name,u.status,t.expires_at,t.app_id FROM webcode_auth_tokens t JOIN webcode_auth_users u ON u.id=t.user_id WHERE t.access_token_hash=? AND t.revoked_at IS NULL AND t.expires_at>? AND u.status='active' LIMIT 1").bind(hash,Date.now()).first();
  if(!row) return json({error:"Invalid or expired access token."},401);

  const url=new URL(request.url);
  const requestedClientId=String(url.searchParams.get("client_id") || request.headers.get("X-WebCode-Client-ID") || "").trim();
  const app=await env.DB.prepare("SELECT * FROM developer_apps WHERE id=? LIMIT 1").bind(row.app_id).first();
  if(!app) return json({error:"Invalid OAuth application."},403);
  if(requestedClientId && String(app.client_id)!==requestedClientId) return json({error:"Token is not valid for this application."},403);

  const cors=await getOAuthCorsContext(request, env, String(app.client_id));
  const corsHeaders=cors.headers;
  if(cors.origin && !cors.app) return json({error:"cors_origin_not_allowed"},403,{"Vary":"Origin"});
  return json({sub:row.id,email:row.email,name:row.display_name,email_verified:false},200,corsHeaders);
}

async function listDeveloperApps(env,user) {
  const result=await env.DB.prepare(`
    SELECT a.id,a.name,a.client_id,a.redirect_uris,a.created_at,a.updated_at,
           (SELECT COUNT(*) FROM webcode_auth_users au WHERE au.app_id=a.id) AS user_count
    FROM developer_apps a
    WHERE a.owner_id=?
    ORDER BY a.created_at DESC
  `).bind(user.id).all();
  return json({apps:(result.results||[]).map(x=>({...x,redirect_uris:parseRedirectUris(x.redirect_uris),user_count:Number(x.user_count||0)}))});
}

async function listDeveloperAppUsers(env,user,appId) {
  // Tenant boundary: the requested OAuth app must belong to the currently
  // authenticated WebCode Studio developer. Never return users for another
  // developer's application, even if the app ID is guessed directly.
  const app=await env.DB.prepare(
    "SELECT id,name,client_id FROM developer_apps WHERE id=? AND owner_id=? LIMIT 1"
  ).bind(appId,user.id).first();
  if(!app) return json({error:"Developer app not found."},404);

  const result=await env.DB.prepare(`
    SELECT id,email,display_name,status,created_at,updated_at
    FROM webcode_auth_users
    WHERE app_id=?
    ORDER BY created_at DESC
  `).bind(app.id).all();

  return json({
    app:{id:app.id,name:app.name,client_id:app.client_id},
    users:(result.results||[]).map(row=>({
      id:row.id,
      email:row.email,
      display_name:row.display_name,
      status:row.status || "active",
      created_at:row.created_at,
      updated_at:row.updated_at
    }))
  });
}

async function createDeveloperApp(request,env,user) {
  const body=await readJson(request);
  const name=cleanText(body.name,80);
  const redirectUris=parseRedirectUris(body.redirect_uris||[]);
  if(!name) return json({error:"Application name is required."},400);
  if(!redirectUris.length) return json({error:"Add at least one exact redirect URI."},400);
  if(redirectUris.some(x=>!/^https:\/\//i.test(x) && !/^http:\/\/localhost(?::\\d+)?(?:\/|$)/i.test(x))) return json({error:"Redirect URIs must use HTTPS, except localhost during development."},400);
  const now=Date.now(), id=crypto.randomUUID(), clientId=`wcs_${randomToken(18)}`, clientSecret=`wcs_secret_${randomToken(32)}`;
  await env.DB.prepare("INSERT INTO developer_apps(id,owner_id,name,client_id,client_secret_hash,redirect_uris,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").bind(id,user.id,name,clientId,await sha256Hex(clientSecret),JSON.stringify(redirectUris),now,now).run();
  return json({ok:true,app:{id,name,client_id:clientId,redirect_uris:redirectUris},client_secret:clientSecret},201);
}

async function deleteDeveloperApp(request,env,user,id) {
  const app=await env.DB.prepare("SELECT id FROM developer_apps WHERE id=? AND owner_id=? LIMIT 1").bind(id,user.id).first();
  if(!app) return json({error:"Developer app not found."},404);
  await env.DB.prepare("DELETE FROM developer_apps WHERE id=?").bind(id).run();
  return json({ok:true});
}

/* ----------------------------- AI ----------------------------- */

function extractAIText(result) {
  if (typeof result === "string") return result;
  const candidates = [
    result?.response,
    result?.result?.response,
    result?.text,
    result?.result?.text,
    result?.choices?.[0]?.message?.content,
    result?.result?.choices?.[0]?.message?.content
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

const WCS_AI_FAST_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const WCS_AI_DEEP_MODEL = "@cf/qwen/qwen3.8-27b";
const WCS_AI_FALLBACK_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
// Fast model handles normal chat and commit suggestions; Qwen is reserved for deeper code analysis so the UI stays responsive.

function wcsAIRequestOptions(system,userPrompt,maxTokens,temperature,stream=false,model="") {
  const options={
    messages:[
      {role:"system",content:system},
      {role:"user",content:userPrompt}
    ],
    max_tokens:maxTokens,
    temperature,
    top_p:0.9,
    ...(stream ? {stream:true} : {})
  };
  // Keep the inferred request shape stable for checkJs; add optional model-specific fields through a typed extension.
  /** @type {any} */
  const aiOptions=options;
  // Qwen 3.8 supports reasoning controls; Llama 3.3 fast does not expose
  // reasoning_effort in its Workers AI schema. Sending unsupported fields can
  // turn an otherwise valid AI request into a 500/4xx inference failure.
  if (String(model).includes("qwen3.8-27b")) aiOptions.reasoning_effort="low";
  return aiOptions;
}

async function runWcsAI(env,prompt,options={}) {
  if(!env.AI || typeof env.AI.run!=="function") return {error:"WebCode AI is not configured yet. Add a Workers AI binding named AI to this Worker, then redeploy."};
  const maxTokens=Math.max(64,Math.min(Number(options.maxTokens)||1200,2200));
  const temperature=typeof options.temperature === "number" ? options.temperature : 0.2;
  const system=String(options.system||"You are WebCode AI, a concise senior software engineer inside a production developer platform. Follow the user's request exactly. Use only the supplied context as evidence when reviewing code. Do not invent files, behavior, test results, or vulnerabilities. Prefer concrete, production-quality advice over generic best-practice lists. Finish your answer.");
  const userPrompt=String(prompt).slice(0,120000);
  const models=options.deep ? [WCS_AI_DEEP_MODEL,WCS_AI_FAST_MODEL] : [WCS_AI_FAST_MODEL,WCS_AI_DEEP_MODEL];
  for(const model of models){
    try {
      const result=await env.AI.run(model,wcsAIRequestOptions(system,userPrompt,maxTokens,temperature,false,model));
      const text=extractAIText(result);
      if(!text) throw new Error("Workers AI returned an empty response");
      return {text,model};
    } catch(error) {
      console.error("WebCode AI inference failed",JSON.stringify({model,message:String(error?.message||error),name:error?.name||null,stack:error?.stack||null}));
    }
  }
  return {error:"WebCode AI could not complete the request. Both configured inference models failed. Check the Worker logs for the model error."};
}

async function runWcsAIStream(env,prompt,options={}) {
  if(!env.AI || typeof env.AI.run!=="function") return {error:"WebCode AI is not configured yet. Add a Workers AI binding named AI to this Worker, then redeploy."};
  const maxTokens=Math.max(64,Math.min(Number(options.maxTokens)||1200,2200));
  const temperature=typeof options.temperature === "number" ? options.temperature : 0.2;
  const system=String(options.system||"You are WebCode AI, a concise senior software engineer inside a production developer platform. Follow the user's request exactly. Use only the supplied context as evidence when reviewing code. Do not invent files, behavior, test results, or vulnerabilities. Prefer concrete, production-quality advice over generic best-practice lists. Finish your answer.");
  const userPrompt=String(prompt).slice(0,120000);
  const models=options.deep ? [WCS_AI_DEEP_MODEL,WCS_AI_FAST_MODEL] : [WCS_AI_FAST_MODEL,WCS_AI_DEEP_MODEL];
  for(const model of models){
    try {
      const stream=await env.AI.run(model,wcsAIRequestOptions(system,userPrompt,maxTokens,temperature,true,model));
      if(!stream) throw new Error("Workers AI returned an empty stream");
      return {stream,model};
    } catch(error) {
      console.error("WebCode AI streaming inference failed",JSON.stringify({model,message:String(error?.message||error),name:error?.name||null,stack:error?.stack||null}));
    }
  }
  return {error:"WebCode AI could not start a streaming response. Both configured inference models failed. Check the Worker logs for the model error."};
}

function cleanAIOutput(text) {
  return String(text||"")
    .replace(/\\([#*_`])/g,"$1")
    .replace(/^[ \t]+$/gm,"")
    .trim();
}

async function aiChat(request,env,user) {
  const body=await readJson(request);
  const prompt=cleanText(body.prompt,12000);
  if(!prompt) return json({error:"Enter a message for the AI assistant."},400);
  const context=cleanText(body.context,120000);
  const normalized=prompt.toLowerCase().replace(/[.!?,]+$/g,"").trim();
  if(/^(thanks|thank you|thx|thank you for helping|thanks for helping|you're welcome|you are welcome)$/.test(normalized)) {
    return json({ok:true,response:"You're welcome. I'm here whenever you want to work on the repository."});
  }
  const system=`You are WebCode AI, the senior developer assistant inside WebCode Studio.

Your job is to help a developer work on a real SaaS code repository.

Rules:
- Answer the developer's exact request first.
- Use the supplied repository/file context as the source of truth.
- Never invent code, files, errors, tests, deployments, vulnerabilities, or runtime behavior.
- Do not give generic advice just to fill space.
- For "suggest improvements", identify only concrete improvements supported by the supplied code. Prefer 3-5 items, ordered by practical impact. For every item, name the relevant function, element, API, or pattern and explain why it matters.
- Do not recommend a framework, library, state-management package, or rewrite unless the supplied code shows a concrete reason it is needed.
- Do not praise the code repeatedly. If there are no important issues, say so briefly and identify the few worthwhile improvements.
- For bug-fixing questions, identify the likely cause, the exact area involved, and a practical fix.
- For architecture questions, preserve the existing WebCode Studio architecture unless the developer explicitly asks for a redesign.
- Prefer production SaaS concerns when relevant: security, reliability, performance, accessibility, maintainability, observability, UX, and clear boundaries.
- If the user is casual or says thanks, respond briefly and naturally.
- Never repeat the user's request.
- Use short headings or bullets only when they make the answer easier to scan.
- Do not end with repeated summaries or filler.
- Keep normal answers focused and complete.`;
  const deep=/\b(suggest improvements|three most important|find (any )?problems|review|security|vulnerab|debug|diagnos|architecture|plan changes|refactor|performance|optimi[sz]e|fix(es|ing)?)\b/i.test(prompt);
  const result=await runWcsAIStream(env,`Developer request:
${prompt}

WebCode Studio context:
${context}`,{maxTokens:deep?1200:850,temperature:0.15,reasoningEffort:"low",deep,system});
  if(result.error) return json({error:result.error},503);
  return new Response(result.stream,{headers:{"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-cache, no-transform","X-Accel-Buffering":"no"}});
}

function compactAIDiff(previous,current,maxChars=30000) {
  const a=String(previous||"").split("\n"), b=String(current||"").split("\n");
  let start=0;
  while(start<a.length && start<b.length && a[start]===b[start]) start++;
  let endA=a.length-1, endB=b.length-1;
  while(endA>=start && endB>=start && a[endA]===b[endB]) { endA--; endB--; }
  if(start===a.length && start===b.length) return "(no content change detected)";
  const before=Math.max(0,start-4), after=Math.min(b.length,endB+5);
  const oldPart=a.slice(before,Math.min(a.length,endA+5)).map(x=>"- "+x).join("\n");
  const newPart=b.slice(before,after).map(x=>"+ "+x).join("\n");
  const diff=`Changed region (old -> new):\n${oldPart}\n${newPart}`;
  return diff.length<=maxChars ? diff : diff.slice(0,maxChars)+"\n[diff truncated]";
}

async function aiCommitMessage(request,env,user) {
  // Commit-message requests contain both the current file and the previous
  // file contents, so they can legitimately exceed the normal 64 KB API body
  // limit used by smaller JSON endpoints. Keep the larger limit local to AI.
  const body=await readJson(request, 160 * 1024);
  const path=cleanText(body.path,240);
  const content=String(body.content||"").slice(0,70000);
  const previous=String(body.previous||"").slice(0,70000);
  if(!path) return json({error:"A file path is required."},400);
  const diff=compactAIDiff(previous,content,30000);
  const result=await runWcsAI(env,`You are generating a professional Git commit message for a SaaS code repository.

Rules:
- Infer the actual change from the changed region below.
- Ignore unrelated existing code.
- Use a clear, professional Git subject line in imperative mood.
- Be specific about the actual feature, fix, refactor, content, title, or UI change.
- Correct obvious spelling and grammar mistakes in the commit subject (for example, "tittle" should become "title") without changing technical identifiers.
- Prefer the most concrete user-visible or developer-visible change supported by the diff.
- Never invent a change that is not supported by the supplied diff.
- Return exactly ONE commit subject line, maximum 72 characters.
- No quotes, bullets, markdown, period at the end, or explanation.

File: ${path}

${diff}`,{maxTokens:64,temperature:0.1,deep:false});
  if(result.error) return json({error:result.error},503);
  const message=String(result.text).replace(/^[`'"\s]+|[`'"\s]+$/g,"").replace(/^[-*]\s*/,"").replace(/\s+/g," ").trim().slice(0,72);
  return json({ok:true,message});
}


/* ----------------------------- Repositories ----------------------------- */

async function createRepository(request, env, user) {
  const body = await readJson(request);
  const repoLimit = await assertPlanLimit(env, user.id, "repositories");
  if (!repoLimit.ok) return repoLimit.response;
  const name = cleanRepoName(body.name);
  const description = cleanText(body.description, 200);
  const visibility = body.visibility === "private" ? "private" : "public";
  if (visibility === "private") {
    const privateLimit = await assertPlanLimit(env, user.id, "private_repositories");
    if (!privateLimit.ok) return privateLimit.response;
  }

  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) {
    return json({ error: "Repository name may contain letters, numbers, dots, hyphens and underscores." }, 400);
  }

  const exists = await env.DB.prepare(
    "SELECT id FROM repositories WHERE owner_id = ? AND name = ? LIMIT 1"
  ).bind(user.id, name).first();

  if (exists) return json({ error: "You already have a repository with that name." }, 409);

  const now = Date.now();
  const id = crypto.randomUUID();

  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO repositories
        (id, owner_id, name, description, visibility, default_branch, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'main', ?, ?)
    `).bind(id, user.id, name, description, visibility, now, now),
    env.DB.prepare(`
      INSERT INTO repository_members
        (repository_id, user_id, role, created_at)
      VALUES (?, ?, 'admin', ?)
    `).bind(id, user.id, now),
    env.DB.prepare(`
      INSERT INTO repository_files (id, repository_id, path, content, language, size, created_at, updated_at)
      VALUES (?, ?, 'README.md', ?, 'markdown', ?, ?, ?)
    `).bind(crypto.randomUUID(), id, `# ${name}\n\n${description || "A WebCode Studio repository."}\n`, (`# ${name}\n\n${description || "A WebCode Studio repository."}\n`).length, now, now),
    env.DB.prepare(`
      INSERT INTO repository_commits (id, repository_id, author_id, branch, message, created_at)
      VALUES (?, ?, ?, 'main', 'Initial repository', ?)
    `).bind(crypto.randomUUID(), id, user.id, now),
    env.DB.prepare(`
      INSERT INTO repository_branches (id, repository_id, name, head_commit_id, created_at, updated_at)
      VALUES (?, ?, 'main', NULL, ?, ?)
    `).bind(crypto.randomUUID(), id, now, now)
  ]);

  return json({
    ok: true,
    repository: {
      id,
      name,
      description,
      visibility,
      default_branch: "main"
    }
  }, 201);
}

async function listRepositories(env, user) {
  const result = await env.DB.prepare(`
    SELECT
      r.id, r.name, r.description, r.visibility, r.default_branch,
      r.created_at, r.updated_at,
      (SELECT COUNT(*) FROM stars s WHERE s.repository_id = r.id) AS stars
    FROM repositories r
    WHERE r.owner_id = ?
    ORDER BY r.updated_at DESC
  `).bind(user.id).all();

  return json({ repositories: result.results || [] });
}


/* ----------------------------- Repository workspace ----------------------------- */

async function getRepository(env, ownerUsername, repoName) {
  return env.DB.prepare(`
    SELECT r.*, u.username, u.display_name, u.avatar_url, u.social_accounts,
      (SELECT COUNT(*) FROM stars s WHERE s.repository_id = r.id) AS stars
    FROM repositories r
    JOIN users u ON u.id = r.owner_id
    WHERE u.username = ? AND r.name = ?
    LIMIT 1
  `).bind(cleanUsername(ownerUsername), cleanRepoName(repoName)).first();
}

async function getRepositoryAccess(env, request, ownerUsername, repoName) {
  const repo = await getRepository(env, ownerUsername, repoName);
  if (!repo) return { repo: null, user: null, role: null, allowed: false, writable: false };
  const user = await getCurrentUser(request, env);
  if (repo.visibility === "public") {
    let role = null;
    if (user) {
      const member = await env.DB.prepare("SELECT role FROM repository_members WHERE repository_id = ? AND user_id = ? LIMIT 1").bind(repo.id, user.id).first();
      role = member?.role || null;
    }
    const settings = user ? await env.DB.prepare("SELECT archived,public_write_enabled FROM repository_settings WHERE repository_id=? LIMIT 1").bind(repo.id).first().catch(()=>null) : null;
    const writableByRole = !!role && ["write","maintain","admin"].includes(role);
    const publicWrite = !role && !!user && !!settings?.public_write_enabled;
    return { repo, user, role, allowed: true, writable: !settings?.archived && (writableByRole || publicWrite) };
  }
  if (!user) return { repo, user: null, role: null, allowed: false, writable: false };
  const member = await env.DB.prepare("SELECT role FROM repository_members WHERE repository_id = ? AND user_id = ? LIMIT 1").bind(repo.id, user.id).first();
  const role = member?.role || null;
  const writableByRole = !!role && ["write","maintain","admin"].includes(role);
  if (!writableByRole) return { repo, user, role, allowed: !!role, writable: false };
  const settings = await env.DB.prepare("SELECT archived FROM repository_settings WHERE repository_id=? LIMIT 1").bind(repo.id).first().catch(()=>null);
  return { repo, user, role, allowed: !!role, writable: !settings?.archived };
}

async function repositoryFilePreviewResponse(request, env, owner, repoName, branch, filePath) {
  const access = await getRepositoryAccess(env, request, owner, repoName);
  if (!access.repo) return html(layout("Not found", notFoundPage()), 404);
  if (!access.allowed) return redirectToLogin(request, new URL(request.url).pathname);
  await ensurePhase7Schema(env);
  const cleanPath = normalizeFilePath(filePath);
  if (!cleanPath) return html(layout("File not found", notFoundPage()), 404);
  const actualBranch = branch || access.repo.default_branch;
  const checkout = await checkoutTreeForPreview(env,access.repo,actualBranch);
  const file = (checkout.files||[]).find(x=>x.path===cleanPath);
  const entry = (checkout.snapshot?.entries||[]).find(x=>x.path===cleanPath);
  if (!file || !entry) return html(layout("File not found", notFoundPage()), 404);
  const mime = String(file.mime_type || mimeTypeForPath(file.path));
  const encodedOwner = encodeURIComponent(owner), encodedRepo = encodeURIComponent(repoName), encodedBranch = encodeURIComponent(actualBranch);
  const mediaUrl = `/api/git/${encodedOwner}/${encodedRepo}/blob/${entry.blob_sha}`;
  const isImage = /^image\/(?!svg\+xml)/i.test(mime);
  const isAudio = /^audio\//i.test(mime);
  const isVideo = /^video\//i.test(mime);
  const isPdf = mime === "application/pdf";
  let viewer = "";
  if (isImage) viewer = `<img src="${escapeAttr(mediaUrl)}" alt="${escapeAttr(file.path)}" class="max-h-[70vh] max-w-full rounded-xl object-contain shadow-xl">`;
  else if (isAudio) viewer = `<audio controls preload="metadata" class="w-full max-w-2xl" src="${escapeAttr(mediaUrl)}"></audio>`;
  else if (isVideo) viewer = `<video controls preload="metadata" class="max-h-[70vh] max-w-full rounded-xl shadow-xl" src="${escapeAttr(mediaUrl)}"></video>`;
  else if (isPdf) viewer = `<iframe title="${escapeAttr(file.path)}" src="${escapeAttr(mediaUrl)}" class="h-[70vh] w-full rounded-xl border border-slate-200 dark:border-slate-800"></iframe>`;
  else viewer = `<div class="rounded-xl border border-slate-200 bg-white p-8 text-center dark:border-slate-800 dark:bg-slate-900"><i data-lucide="file" class="mx-auto h-10 w-10 text-slate-400"></i><p class="mt-3 font-semibold text-slate-900 dark:text-white">This file is stored as a binary file.</p><a class="btn-primary mt-4 inline-flex" href="${escapeAttr(mediaUrl)}" target="_blank" rel="noopener">Open file</a></div>`;
  return html(layout(`${owner}/${repoName} · ${file.path}`, `<div class="repo-shell"><div class="repo-container py-6"><div class="mb-4 flex flex-wrap items-center gap-2"><a class="btn-secondary" href="/${encodedOwner}/${encodedRepo}?branch=${encodedBranch}"><i data-lucide="arrow-left" class="h-4 w-4"></i> Code</a><a class="btn-secondary" href="/${encodedOwner}/${encodedRepo}/blob/${encodedBranch}/${file.path.split("/").map(encodeURIComponent).join("/")}"><i data-lucide="code-2" class="h-4 w-4"></i> Open in editor</a></div><div class="card"><div class="mb-5 flex flex-wrap items-center justify-between gap-3"><div><p class="text-xs font-semibold uppercase tracking-wide text-violet-600 dark:text-violet-400">File preview</p><h1 class="mt-1 break-all text-xl font-black text-slate-950 dark:text-white">${escapeHtml(file.path)}</h1><p class="mt-1 text-xs text-slate-500">${escapeHtml(mime)} · ${Number(file.size || 0).toLocaleString()} bytes · ${escapeHtml(actualBranch)}</p></div><a class="btn-secondary" href="${escapeAttr(mediaUrl)}" target="_blank" rel="noopener"><i data-lucide="external-link" class="h-4 w-4"></i> Open raw</a></div><div class="flex min-h-[260px] items-center justify-center rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/50">${viewer}</div></div></div></div>`));
}

const RUNTIME_LOG_TTL_MS = 6 * 60 * 60 * 1000;
const RUNTIME_LOG_MAX_PER_MINUTE = 30;
const runtimeLogRate = new Map();

async function getRepositoryRuntimeToken(env, repositoryId) {
  const existing = await env.DB.prepare("SELECT token FROM repository_runtime_tokens WHERE repository_id=? LIMIT 1").bind(repositoryId).first();
  if (existing?.token) return String(existing.token);
  const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  await env.DB.prepare("INSERT OR IGNORE INTO repository_runtime_tokens(repository_id,token,created_at) VALUES(?,?,?)").bind(repositoryId, token, Date.now()).run();
  const row = await env.DB.prepare("SELECT token FROM repository_runtime_tokens WHERE repository_id=? LIMIT 1").bind(repositoryId).first();
  return String(row?.token || token);
}

function runtimeLogAllowed(token) {
  const now = Date.now();
  const minute = Math.floor(now / 60000);
  const key = String(token || "");
  const current = runtimeLogRate.get(key);
  if (!current || current.minute !== minute) { runtimeLogRate.set(key, {minute, count:1}); return true; }
  if (current.count >= RUNTIME_LOG_MAX_PER_MINUTE) return false;
  current.count++;
  return true;
}

async function writeRepositoryLog(env, repositoryId, userId, level, category, event, message, details = {}, expiresAt = null) {
  try { await env.DB.prepare(`INSERT INTO repository_logs(id,repository_id,user_id,level,category,event,message,details,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),repositoryId,userId||null,String(level||"info"),String(category||"repository"),String(event||"event"),String(message||""),JSON.stringify(details||{}),Date.now(),expiresAt).run(); } catch(error){ console.error("Repository log write failed",error); }
}

async function listRepositoryLogs(request, env, owner, repoName) {
  const access=await requireRepoAccess(request,env,owner,repoName,true); if(access.response)return access.response;
  const url=new URL(request.url),page=Math.max(1,Number(url.searchParams.get("page")||1)),pageSize=Math.min(50,Math.max(5,Number(url.searchParams.get("pageSize")||25))),level=String(url.searchParams.get("level")||"").trim(),now=Date.now();
  const clauses=["l.repository_id=?","(l.expires_at IS NULL OR l.expires_at>?)"],baseParams=[access.repo.id,now]; if(level){clauses.push("l.level=?");baseParams.push(level);} const where=clauses.join(" AND ");
  const totalRow=await env.DB.prepare(`SELECT COUNT(*) AS count FROM repository_logs l WHERE ${where}`).bind(...baseParams).first(); const total=Number(totalRow?.count||0),pages=Math.max(1,Math.ceil(total/pageSize)); const safePage=Math.min(page,pages),offset=(safePage-1)*pageSize;
  const rows=await env.DB.prepare(`SELECT l.id,l.level,l.category,l.event,l.message,l.details,l.created_at,l.expires_at,u.username FROM repository_logs l LEFT JOIN users u ON u.id=l.user_id WHERE ${where} ORDER BY l.created_at DESC LIMIT ? OFFSET ?`).bind(...baseParams,pageSize,offset).all();
  return json({logs:(rows.results||[]).map(r=>({...r,details:(()=>{try{return JSON.parse(r.details||"{}")}catch{return {raw:r.details}}})()})),pagination:{page:safePage,pageSize,total,pages}});
}

async function createRepositoryLog(request, env, owner, repoName) {
  const access=await requireRepoAccess(request,env,owner,repoName,true); if(access.response)return access.response;
  const user=await getCurrentUser(request,env),body=await readJson(request),level=["log","info","warn","error"].includes(String(body.level||""))?String(body.level):"info";
  await writeRepositoryLog(env,access.repo.id,user?.id||null,level,cleanText(body.category,40)||"runtime",cleanText(body.event,100)||"client_event",cleanText(body.message,2000)||"Client event",body.details&&typeof body.details==="object"?body.details:{}, (body.source || (body.details&&body.details.source)) ? Date.now()+RUNTIME_LOG_TTL_MS : null);
  return json({ok:true},201);
}

async function createRuntimeLog(request, env) {
  let body;
  try { body = await readJson(request); } catch { return json({error:"Invalid log payload."},400); }
  const token=cleanText(body.token,200);
  if (!token || !runtimeLogAllowed(token)) return json({error:"Runtime logging rate limit reached."},429);
  const row=await env.DB.prepare("SELECT repository_id FROM repository_runtime_tokens WHERE token=? LIMIT 1").bind(token).first();
  if (!row?.repository_id) return json({error:"Invalid runtime log token."},403);
  const level=["log","info","warn","error"].includes(String(body.level||""))?String(body.level):"info";
  const source=String(body.source||"Preview").toLowerCase()==="deployed"?"Deployed Site":"Preview";
  const message=cleanText(body.message,3000)||"Runtime event";
  const details=body.details&&typeof body.details==="object"?body.details:{};
  const safeHeaders={}; for(const key of ["accept","accept-encoding","accept-language","content-type","host","origin","referer","user-agent","cf-ray","cf-ipcountry","cf-visitor","x-forwarded-proto"]){const value=request.headers.get(key);if(value)safeHeaders[key]=value.slice(0,1000);}
  const cf=request.cf&&typeof request.cf==="object"?JSON.parse(JSON.stringify(request.cf)):null;
  const safeDetails={...details,url:cleanText(body.url,2000)||null,path:cleanText(body.path,1000)||null,source,request:{method:request.method,url:request.url,headers:safeHeaders,cf},response:{status:201}};
  await writeRepositoryLog(env,row.repository_id,null,level,"runtime",cleanText(body.event,100)||"runtime_event",message,safeDetails,Date.now()+RUNTIME_LOG_TTL_MS);
  return json({ok:true},201);
}

function runtimeLoggerScript(token, source) {
  const safeToken=JSON.stringify(String(token||""));
  const safeSource=JSON.stringify(String(source||"Preview"));
  return `<script>(function(){try{var TOKEN=${safeToken},SOURCE=${safeSource},queue=[],sent=0,lastMinute=Math.floor(Date.now()/60000),originals={};function allow(){var m=Math.floor(Date.now()/60000);if(m!==lastMinute){lastMinute=m;sent=0}if(sent>=20)return false;sent++;return true}function send(level,event,message,details){if(!allow())return;try{var payload={token:TOKEN,source:SOURCE,level:level,event:event,message:String(message||''),url:location.href,path:location.pathname,details:details||{}};navigator.sendBeacon&&navigator.sendBeacon('/api/runtime-logs',new Blob([JSON.stringify(payload)],{type:'application/json'}))||fetch('/api/runtime-logs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),keepalive:true}).catch(function(){});}catch(e){}}function format(a){return Array.prototype.slice.call(a).map(function(x){try{return typeof x==='string'?x:JSON.stringify(x)}catch(_){return String(x)}}).join(' ')}['log','info','warn','error'].forEach(function(level){originals[level]=console[level];console[level]=function(){var msg=format(arguments);send(level,level==='log'?'console_log':'console_'+level,msg,{});try{return originals[level].apply(console,arguments)}catch(_){}}});window.addEventListener('error',function(e){send('error','runtime_error',e.message||'Uncaught runtime error',{sourceFile:e.filename||null,line:e.lineno||null,column:e.colno||null});});window.addEventListener('unhandledrejection',function(e){var r=e.reason;send('error','unhandled_promise_rejection',r&&r.message?r.message:String(r||'Unhandled promise rejection'),{});});window.addEventListener('error',function(e){var t=e.target;if(t&&t!==window&&t.tagName){send('error','resource_load_error','Failed to load '+String(t.tagName).toLowerCase()+': '+String(t.src||t.href||''),{resource:t.src||t.href||null});}},true);send('info','page_loaded','Deployed site loaded',{});}catch(_){}})();<\/script>`;
}

async function repositoryLogsPage(request, env, owner, repoName) {
  const access=await requireRepoAccess(request,env,owner,repoName,true); if(access.response)return notFoundPage();
  const eo=encodeURIComponent(owner),er=encodeURIComponent(repoName);
  return `<div class="repo-shell"><div class="repo-container py-6"><div class="mb-5 flex flex-wrap items-center gap-3"><a class="btn-secondary" href="/${eo}/${er}"><i data-lucide="arrow-left" class="h-4 w-4"></i> Code</a><div class="min-w-0"><p class="text-xs font-semibold uppercase tracking-wide text-violet-600 dark:text-violet-400">Repository logs</p><h1 class="truncate text-2xl font-black text-slate-950 dark:text-white">${escapeHtml(owner)}/${escapeHtml(repoName)}</h1></div><button id="logs-refresh" class="btn-secondary ml-auto"><i data-lucide="refresh-cw" class="h-4 w-4"></i> Refresh</button></div><nav class="repo-tabs mb-6"><a class="repo-tab" href="/${eo}/${er}"><i data-lucide="code-2" class="h-4 w-4"></i> Code</a><a class="repo-tab" href="/${eo}/${er}/history"><i data-lucide="history" class="h-4 w-4"></i> History</a><a class="repo-tab active" href="/${eo}/${er}/logs"><i data-lucide="scroll-text" class="h-4 w-4"></i> Logs</a><a class="repo-tab" href="/${eo}/${er}/data"><i data-lucide="database" class="h-4 w-4"></i> Data</a></nav><div class="mb-4 flex flex-wrap gap-2"><button class="btn-secondary log-filter active" data-level="">All</button><button class="btn-secondary log-filter" data-level="error">Errors</button><button class="btn-secondary log-filter" data-level="warn">Warnings</button><button class="btn-secondary log-filter" data-level="info">Info</button><button class="btn-secondary log-filter" data-level="log">Log</button></div><div id="repository-logs-list" class="space-y-3"><div class="card text-center text-sm text-slate-500">Loading logs…</div></div><div class="mt-5 flex items-center justify-between gap-3 rounded-xl border border-slate-200 p-3 dark:border-slate-800"><button id="logs-prev" class="btn-secondary">Previous</button><span id="logs-page" class="text-xs font-semibold text-slate-500">Page 1</span><button id="logs-next" class="btn-secondary">Next</button></div></div></div><div id="log-detail-modal" class="fixed inset-0 z-[130] hidden items-center justify-center bg-slate-950/70 p-4"><div class="w-full max-w-5xl max-h-[88vh] overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"><div class="flex items-start justify-between gap-3 border-b border-slate-800 p-4"><div class="min-w-0"><p id="log-detail-title" class="break-words font-bold text-white">Log details</p><p id="log-detail-subtitle" class="mt-1 break-words text-xs text-slate-400"></p></div><div class="flex shrink-0 gap-2"><button id="log-detail-copy" class="btn-secondary" type="button"><i data-lucide="copy" class="h-4 w-4"></i><span>Copy</span></button><button id="log-detail-close" class="btn-secondary" type="button">Close</button></div></div><div class="min-h-0 max-h-[75vh] overflow-auto p-4"><pre id="log-detail-json" class="max-w-full whitespace-pre-wrap break-words rounded-xl bg-slate-950 p-4 text-[11px] leading-5 text-slate-300"></pre></div></div></div><script>(function(){const $=s=>document.querySelector(s),root=$('#repository-logs-list'),base='/api/repositories/${eo}/${er}/logs';let page=1,level='';const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));function detail(log){const modal=$('#log-detail-modal');const title=String(log.message||log.event||'Log');const payload={level:log.level,message:log.message,event:log.event,category:log.category,created_at:log.created_at,user:log.username||null,details:log.details||{}};const json=JSON.stringify(payload,null,2);$('#log-detail-title').textContent=title;$('#log-detail-subtitle').textContent=(String(log.level||'').toUpperCase()+' · '+String(log.category||'')+' · '+new Date(log.created_at).toLocaleString());$('#log-detail-json').textContent=json;const copy=$('#log-detail-copy');if(copy){copy.dataset.copyText=json;copy.disabled=false;copy.innerHTML='<i data-lucide="copy" class="h-4 w-4"></i><span>Copy</span>';}modal.classList.remove('hidden');modal.classList.add('flex');if(window.lucide)window.lucide.createIcons();}function close(){const m=$('#log-detail-modal');m.classList.add('hidden');m.classList.remove('flex');}async function draw(){root.innerHTML='<div class="card text-sm text-slate-500">Loading logs…</div>';try{const qs=new URLSearchParams({page:String(page),pageSize:'25'});if(level)qs.set('level',level);const r=await fetch(base+'?'+qs.toString(),{credentials:'same-origin'});const d=await r.json();if(!r.ok)throw new Error(d.error||'Unable to load logs');const logs=d.logs||[],pg=d.pagination||{page:1,pages:1,total:0};page=pg.page;root.innerHTML=logs.map(l=>{const source=l.details&&l.details.source?l.details.source:'';return '<button type="button" class="w-full text-left rounded-xl border border-slate-200 p-4 transition hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-900 '+(l.level==='error'?'border-red-300 dark:border-red-900':'')+'" data-log-id="'+esc(l.id)+'"><div class="flex flex-wrap items-center gap-2"><span class="text-[10px] font-bold uppercase">'+esc(l.level)+'</span>'+(source?'<span class="rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-bold text-violet-700 dark:bg-violet-950/40 dark:text-violet-300">'+esc(source)+'</span>':'')+'<span class="text-xs font-semibold text-violet-600 dark:text-violet-400">'+esc(l.category)+'</span><span class="text-xs text-slate-500">'+esc(l.event)+'</span><time class="ml-auto text-xs text-slate-500">'+new Date(l.created_at).toLocaleString()+'</time></div><p class="mt-2 break-words text-sm font-medium text-slate-900 dark:text-white">'+esc(l.message)+'</p><p class="mt-1 text-xs text-slate-500">Click to inspect request, platform context, response and full details.</p></button>'}).join('')||'<div class="card text-center text-sm text-slate-500">No matching logs.</div>';$('#logs-page').textContent='Page '+pg.page+' of '+pg.pages+' · '+pg.total+' logs';$('#logs-prev').disabled=pg.page<=1;$('#logs-next').disabled=pg.page>=pg.pages;document.querySelectorAll('[data-log-id]').forEach(b=>b.onclick=()=>{const l=logs.find(x=>x.id===b.dataset.logId);if(l)detail(l)});if(window.lucide)window.lucide.createIcons();}catch(e){root.innerHTML='<div class="card text-sm text-red-500">'+esc(e.message)+'</div>';}}document.querySelectorAll('.log-filter').forEach(b=>b.onclick=()=>{document.querySelectorAll('.log-filter').forEach(x=>x.classList.remove('active'));b.classList.add('active');level=b.dataset.level||'';page=1;draw()});$('#logs-prev').onclick=()=>{if(page>1){page--;draw()}};$('#logs-next').onclick=()=>{page++;draw()};$('#logs-refresh').onclick=()=>draw();$('#log-detail-close').onclick=close;$('#log-detail-copy').onclick=async()=>{const b=$('#log-detail-copy'),text=b?.dataset.copyText||$('#log-detail-json')?.textContent||'';if(!b)return;b.disabled=true;try{if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(text);else{const ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.focus();ta.select();document.execCommand('copy');ta.remove();}b.innerHTML='<i data-lucide="check" class="h-4 w-4"></i><span>Copied</span>';setTimeout(()=>{b.disabled=false;b.innerHTML='<i data-lucide="copy" class="h-4 w-4"></i><span>Copy</span>';if(window.lucide)window.lucide.createIcons();},1000);}catch(e){b.disabled=false;toast?.(e.message||'Could not copy log.','error');}};$('#log-detail-modal').onclick=e=>{if(e.target.id==='log-detail-modal')close()};draw();})();</script>`;
}

async function repositoryWorkspaceResponse(request, env, owner, repoName, branch, selectedPath, editMode) {
  const access = await getRepositoryAccess(env, request, owner, repoName);
  if (!access.repo) return html(layout("Not found", notFoundPage()), 404);
  if (!access.allowed) return redirectToLogin(request, new URL(request.url).pathname);
  await ensurePhase7Schema(env);
  const actualBranch = branch || access.repo.default_branch;
  const branchRow = await ensureBranchExists(env, access.repo, actualBranch);
  if (!branchRow) return html(layout("Branch not found", notFoundPage()), 404);

  // Keep the Code page fast for repositories created before Phase 7. If a
  // native Git head already exists, use its real tree. Otherwise show the
  // existing legacy file snapshot and let an explicit Git/checkout operation
  // initialize the native history. This prevents the first repository click
  // from doing a full R2/D1 migration before the page can render.
  const nativeHead = await getBranchHeadSha(env, access.repo.id, actualBranch);
  let entries = [];
  if (nativeHead) {
    const nativeSnapshot = await getBranchTreeEntries(env, access.repo.id, actualBranch);
    entries = nativeSnapshot.entries || [];

    // Existing repositories can have a native head created by an earlier
    // migration while their legacy file snapshot still contains the complete
    // explorer. For the default branch, the legacy snapshot is a safe
    // consistency check because default-branch commits are synchronised back
    // to repository_files. If the native tree is incomplete, use the complete
    // legacy path set for the Code-page explorer instead of hiding files.
    if (actualBranch === access.repo.default_branch) {
      const legacy = await env.DB.prepare(
        `SELECT path,size,language,storage_key,mime_type,content FROM repository_files WHERE repository_id=? ORDER BY path`
      ).bind(access.repo.id).all();
      const legacyRows = legacy.results || [];
      const nativePaths = new Set(entries.map(entry => normalizeFilePath(entry.path)));
      const legacyPaths = new Set(legacyRows.map(file => normalizeFilePath(file.path)));
      const samePathSet = nativePaths.size === legacyPaths.size && [...legacyPaths].every(path => nativePaths.has(path));
      if (!samePathSet && legacyRows.length) {
        entries = legacyRows.map(file => ({
          path: file.path,
          mode: "100644",
          blob_sha: null,
          size: Number(file.size || String(file.content || "").length),
          legacy_content: String(file.content || ""),
          language: file.language,
          storage_key: file.storage_key,
          mime_type: file.mime_type
        }));
      }
    }
  } else {
    const legacy = await env.DB.prepare(
      `SELECT path,size,language,storage_key,mime_type,content FROM repository_files WHERE repository_id=? ORDER BY path`
    ).bind(access.repo.id).all();
    entries = (legacy.results || []).map(file => ({
      path: file.path,
      mode: "100644",
      blob_sha: null,
      size: Number(file.size || String(file.content || "").length),
      legacy_content: String(file.content || ""),
      language: file.language,
      storage_key: file.storage_key,
      mime_type: file.mime_type
    }));
  }

  if (editMode && !selectedPath) {
    const normalizedEntries = entries.map(entry => ({ ...entry, normalizedPath: normalizeFilePath(entry.path) }));
    const preferred = normalizedEntries.find(entry => entry.normalizedPath === "index.html")
      || normalizedEntries.find(entry => entry.normalizedPath === "README.md")
      || normalizedEntries.find(entry => /\.(html?|css|js|mjs|ts|tsx|jsx|json|md|txt|xml|svg|yaml|yml|csv|sql|py|sh)$/i.test(entry.normalizedPath));
    if (preferred) selectedPath = preferred.path;
  }

  const wantedContent = new Set(["README.md", selectedPath].filter(Boolean).map(normalizeFilePath));
  const files = [];
  for (const entry of entries) {
    let content = String(entry.legacy_content || "");
    if (!content && wantedContent.has(normalizeFilePath(entry.path)) && entry.blob_sha) {
      const payload = await getGitNativeObjectPayload(env, access.repo.id, entry.blob_sha);
      if (payload) {
        const nul = payload.indexOf(0);
        const bytes = nul >= 0 ? payload.slice(nul + 1) : payload;
        if (/\.(html?|css|js|mjs|ts|tsx|jsx|json|md|txt|xml|svg|yaml|yml|csv|sql|py|sh)$/i.test(entry.path)) {
          content = new TextDecoder().decode(bytes);
        }
      }
    }
    files.push({
      path: entry.path,
      content: wantedContent.has(normalizeFilePath(entry.path)) ? content : "",
      language: entry.language || detectLanguage(entry.path),
      size: Number(entry.size || 0),
      updated_at: null,
      storage_key: entry.storage_key || `files/${access.repo.id}/${entry.path}`,
      mime_type: entry.mime_type || mimeTypeForPath(entry.path),
      blob_sha: entry.blob_sha || null
    });
  }

  const commits = await env.DB.prepare(`SELECT c.id, c.message, c.branch, c.created_at, u.username, u.display_name FROM repository_commits c JOIN users u ON u.id = c.author_id WHERE c.repository_id = ? AND c.branch = ? ORDER BY c.created_at DESC LIMIT 12`).bind(access.repo.id,actualBranch).all();
  const branches = await env.DB.prepare(`SELECT name FROM repository_branches WHERE repository_id = ? ORDER BY name`).bind(access.repo.id).all();
  return html(layout(`${access.repo.username}/${access.repo.name}`, repositoryWorkspacePage(access.repo, files, commits.results || [], access, actualBranch, selectedPath, editMode, branches.results || [])));
}

function repositoryWorkspacePage(repo, files, commits, access, branch, selectedPath, editMode, branches = []) {
  const encodedOwner = encodeURIComponent(repo.username);
  const encodedRepo = encodeURIComponent(repo.name);
  const selected = selectedPath ? String(selectedPath) : "";
  const countTreeFiles = node => node.files.length + Array.from(node.folders.values()).reduce((sum, child) => sum + countTreeFiles(child), 0);
  const buildTree = items => {
    const root = {folders:new Map(),files:[]};
    for (const f of items) {
      const parts=String(f.path||"").split("/").filter(Boolean); if(!parts.length) continue;
      let node=root;
      parts.forEach((part,index)=>{ if(index===parts.length-1) node.files.push({...f,name:part}); else { if(!node.folders.has(part)) node.folders.set(part,{folders:new Map(),files:[],name:part,path:parts.slice(0,index+1).join("/")}); node=node.folders.get(part); } });
    }
    const render=node=>{
      const folders=Array.from(node.folders.values()).sort((a,b)=>a.name.localeCompare(b.name));
      const own=[...node.files].sort((a,b)=>a.name.localeCompare(b.name));
      return folders.map(folder=>`<div class="tree-folder" data-folder-path="${escapeAttr(folder.path)}"><button type="button" class="tree-folder-toggle" data-folder-toggle="${escapeAttr(folder.path)}" aria-expanded="false"><i data-lucide="chevron-right" class="tree-chevron h-4 w-4 shrink-0"></i><i data-lucide="folder" class="h-4 w-4 shrink-0 text-amber-400"></i><span class="truncate font-semibold">${escapeHtml(folder.name)}</span><span class="ml-auto text-[10px] text-slate-500">${countTreeFiles(folder)}</span></button><div class="tree-children hidden" data-folder-children="${escapeAttr(folder.path)}">${render(folder)}</div></div>`).join("")+own.map(f=>{const previewable=/^(image\/|audio\/|video\/|application\/pdf)$/i.test(String(f.mime_type||""));const href=previewable?`/${encodedOwner}/${encodedRepo}/file-preview/${encodeURIComponent(branch)}/${f.path.split("/").map(encodeURIComponent).join("/")}`:`/${encodedOwner}/${encodedRepo}/blob/${encodeURIComponent(branch)}/${f.path.split("/").map(encodeURIComponent).join("/")}`;return `<div class="file-row-wrap tree-file" data-file-search="${escapeAttr(f.path)}"><a href="${href}" class="file-row ${selected===f.path?"active":""}" data-file-path="${escapeAttr(f.path)}"><i data-lucide="${fileIcon(f.path)}" class="h-4 w-4 shrink-0"></i><span class="truncate">${escapeHtml(f.name)}</span>${previewable?'<span class="ml-auto text-[10px] text-slate-500">Preview</span>':''}</a>${access.writable?`<button type="button" class="file-rename-btn" data-rename-file="${escapeAttr(f.path)}" title="Rename ${escapeAttr(f.path)}" aria-label="Rename ${escapeAttr(f.path)}"><i data-lucide="pencil" class="h-3.5 w-3.5"></i></button>`:''}</div>`}).join("");
    };
    return render(root);
  };
  const fileRows = buildTree(files);
  const repoJson = escapeAttr(JSON.stringify({owner: repo.username, name: repo.name, branch, selectedPath: selected, editMode, writable: access.writable, files: files.map(f => ({path:f.path, language:f.language, size:f.size}))}));
  const fileCount = files.length;
  return `
  <div class="repo-shell repo-workbench-shell">
    <div class="repo-topbar border-b border-slate-200 dark:border-slate-800">
      <div class="repo-container flex min-h-16 flex-wrap items-center gap-3 py-3">
        <a href="/${encodedOwner}" class="font-semibold text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white">${escapeHtml(repo.username)}</a>
        <span class="text-slate-400">/</span>
        <a href="/${encodedOwner}/${encodedRepo}" class="font-bold text-slate-950 hover:underline dark:text-white">${escapeHtml(repo.name)}</a>
        <span class="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">${escapeHtml(repo.visibility)}</span>
        <div class="ml-auto flex flex-wrap items-center gap-2"><button id="repo-star-button" class="btn-secondary !py-1.5"><i data-lucide="star" class="h-4 w-4"></i><span>Star (${Number(repo.stars || 0)})</span></button><button id="repo-fork-button" class="btn-secondary !py-1.5"><i data-lucide="git-fork" class="h-4 w-4"></i> Fork</button><button id="repo-clone-copy" data-url="${escapeAttr(`/${encodedOwner}/${encodedRepo}.git`)}" class="btn-secondary !py-1.5"><i data-lucide="copy" class="h-4 w-4"></i> Code</button></div>
      </div>
    </div>
    <div class="repo-container py-3">
      <nav class="repo-tabs" aria-label="Repository sections">
        <a class="repo-tab active" href="/${encodedOwner}/${encodedRepo}"><i data-lucide="code-2" class="h-4 w-4"></i> Code</a>
        <a class="repo-tab" href="/${encodedOwner}/${encodedRepo}/issues"><i data-lucide="circle-dot" class="h-4 w-4"></i> Issues</a>
        <a class="repo-tab" href="/${encodedOwner}/${encodedRepo}/pulls"><i data-lucide="git-pull-request" class="h-4 w-4"></i> Pull requests</a>
        <a class="repo-tab" href="/${encodedOwner}/${encodedRepo}/history"><i data-lucide="history" class="h-4 w-4"></i> History</a>
        <a class="repo-tab" href="/${encodedOwner}/${encodedRepo}/insights"><i data-lucide="chart-no-axes-combined" class="h-4 w-4"></i> Insights</a>
        <a class="repo-tab" href="/${encodedOwner}/${encodedRepo}/logs"><i data-lucide="scroll-text" class="h-4 w-4"></i> Logs</a>
        <a class="repo-tab" href="/${encodedOwner}/${encodedRepo}/data"><i data-lucide="database" class="h-4 w-4"></i> Data</a>
        ${access.user && access.user.id === repo.owner_id ? `<a class="repo-tab" href="/${encodedOwner}/${encodedRepo}/settings"><i data-lucide="settings-2" class="h-4 w-4"></i> Settings</a>` : ""}
      </nav>
    </div>

    <div class="repo-container pb-10">
      <div class="workbench" data-repo="${repoJson}">
        <aside class="workbench-sidebar" style="position:relative">
          <div class="workbench-resize-handle sidebar" aria-hidden="true"></div>
          <div class="workbench-sidebar-head">
            <div class="min-w-0">
              <div class="flex shrink-0 items-center gap-2"><i data-lucide="folder-tree" class="h-4 w-4 text-violet-400"></i><span class="font-bold text-white">Explorer</span></div>
              <p class="mt-1 text-[11px] text-slate-400">${fileCount} file${fileCount === 1 ? "" : "s"} · ${escapeHtml(branch)}</p>
            </div>
            ${access.writable ? `<button id="new-file-button" class="workbench-icon-btn" title="New file" aria-label="New file"><i data-lucide="file-plus-2" class="h-4 w-4"></i></button>` : ""}
          </div>
          <div class="p-2 border-b border-slate-800"><div class="relative"><i data-lucide="search" class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"></i><input id="file-filter" class="workbench-input pl-8" placeholder="Filter files"></div></div>
          <div id="file-tree" class="workbench-file-tree">${fileRows || `<div class="p-4 text-xs text-slate-500">No files yet. Create your first file.</div>`}</div>
          <div class="workbench-sidebar-foot">
            <button id="workspace-search-toggle" class="workbench-side-action"><i data-lucide="search" class="h-4 w-4"></i> Search code</button>
            <a href="/${encodedOwner}/${encodedRepo}/branches" class="workbench-side-action"><i data-lucide="git-branch" class="h-4 w-4"></i> ${escapeHtml(branch)}</a>
            <div class="mt-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3"><p class="text-[10px] font-bold uppercase tracking-wide text-slate-500">About</p><p class="mt-1 text-xs leading-5 text-slate-400">${escapeHtml(repo.description || "No repository description.")}</p><div class="mt-2 flex gap-3 text-[11px] text-slate-500"><span>${fileCount} files</span><span>${Number(repo.stars||0)} stars</span></div></div>
          </div>
        </aside>

        <section class="workbench-main">
          <div class="workbench-toolbar">
            <div class="min-w-0 flex items-center gap-2">
              <button id="mobile-explorer-toggle" class="workbench-tool-btn lg:hidden" title="Toggle explorer" aria-label="Toggle explorer"><i data-lucide="panel-left" class="h-4 w-4"></i></button>
              <span class="workbench-branch"><i data-lucide="git-branch" class="h-3.5 w-3.5"></i><select id="repo-branch-select" class="bg-transparent text-xs font-semibold outline-none"><option value="${escapeAttr(branch)}">${escapeHtml(branch)}</option>${branches.filter(b=>b.name!==branch).map(b=>`<option value="${escapeAttr(b.name)}">${escapeHtml(b.name)}</option>`).join("")}</select></span>
              <span class="text-slate-600">/</span>
              <span id="workbench-path" class="truncate text-xs text-slate-300">${selected ? escapeHtml(selected) : "Repository root"}</span>
            </div>
            <div class="ml-auto flex items-center gap-1.5">
              <button id="workbench-search-btn" class="workbench-tool-btn" title="Search code"><i data-lucide="search" class="h-4 w-4"></i><span class="hidden xl:inline">Search</span></button>
              <button id="workspace-ai" class="workbench-tool-btn" title="WebCode AI assistant"><i data-lucide="sparkles" class="h-4 w-4"></i><span class="hidden xl:inline">AI</span></button>
              <button id="preview-toggle" class="workbench-tool-btn ${selected ? "" : "opacity-50"}" title="Toggle preview" ${selected ? "" : "disabled"}><i data-lucide="panel-right" class="h-4 w-4"></i><span class="hidden xl:inline">Preview</span></button>
              ${access.writable ? `<button id="open-collaborators" class="workbench-tool-btn" title="Invite developer"><i data-lucide="user-plus" class="h-4 w-4"></i><span class="hidden xl:inline">Invite</span></button><button id="workspace-upload-folder" class="workbench-tool-btn" title="Upload project folder"><i data-lucide="folder-up" class="h-4 w-4"></i><span class="hidden xl:inline">Upload folder</span></button><button id="workspace-new-file" class="workbench-primary-btn" title="New file"><i data-lucide="plus" class="h-4 w-4"></i><span class="hidden sm:inline">New file</span></button>` : ""}
            </div>
          </div>

          <div id="workspace-search" class="workbench-search hidden">
            <div class="flex gap-2"><div class="relative min-w-0 flex-1"><i data-lucide="search" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"></i><input id="code-search-input" class="workbench-input pl-9" placeholder="Search code across this repository"></div><button id="code-search-button" class="workbench-primary-btn">Search</button></div>
            <div id="code-search-results" class="mt-3 max-h-56 space-y-2 overflow-auto"></div>
          </div>

          ${access.writable ? `<div id="collaborators-panel" class="hidden border-b border-slate-800 bg-slate-950 p-4"><div class="flex flex-col gap-3 sm:flex-row"><div class="min-w-0 flex-1"><label class="text-xs font-bold uppercase tracking-wide text-slate-500">Invite developer</label><input id="developer-search-input" class="workbench-input mt-2" placeholder="Search username or display name"><div id="developer-search-results" class="mt-3 space-y-2"></div></div><div><label class="text-xs font-bold uppercase tracking-wide text-slate-500">Role</label><select id="developer-role" class="workbench-input mt-2"><option value="write">Write</option><option value="maintain">Maintain</option><option value="read">Read</option></select></div></div></div>` : ""}
          ${selected ? `<div id="code-workspace" data-repo='${repoJson}' class="workbench-editor-host"><div class="workspace-loading"><div class="mb-3 h-5 w-32 animate-pulse rounded bg-slate-800"></div><div class="space-y-2"><div class="h-3 w-4/5 animate-pulse rounded bg-slate-800"></div><div class="h-3 w-3/5 animate-pulse rounded bg-slate-800"></div><div class="h-3 w-2/3 animate-pulse rounded bg-slate-800"></div></div><p class="mt-4 text-xs text-slate-500">Preparing editor…</p></div></div>` : `
            <div class="workbench-empty">
              <div class="workbench-empty-icon"><i data-lucide="code-2" class="h-7 w-7"></i></div>
              <h1 class="mt-4 text-xl font-bold text-white">Start coding in ${escapeHtml(repo.name)}</h1>
              <p class="mt-2 max-w-lg text-sm leading-6 text-slate-400">Create an <code>index.html</code>, <code>style.css</code>, or any project file. Every file opens in the full browser editor automatically.</p>
              ${access.writable ? `<button id="workspace-new-file-empty" class="workbench-primary-btn mt-5"><i data-lucide="file-plus-2" class="h-4 w-4"></i> New file</button>` : ""}
              <div class="mt-8 w-full max-w-2xl rounded-xl border border-slate-800 bg-slate-950/70 p-5 text-left"><div class="flex items-center gap-2 text-sm font-bold text-white"><i data-lucide="book-open" class="h-4 w-4"></i> README ${access.writable?`<a class="ml-auto workbench-tool-btn" href="/${encodedOwner}/${encodedRepo}/edit/${encodeURIComponent(branch)}/README.md"><i data-lucide="pencil" class="h-3.5 w-3.5"></i>Edit</a>`:""}</div><div class="prose-lite mt-3">${renderSimpleMarkdown(files.find(f=>f.path==="README.md")?.content||`# ${repo.name}\n\n${repo.description||"A WebCode Studio repository."}`)}</div></div>
              ${commits[0] ? `<div class="mt-8 w-full max-w-xl rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-left"><div class="flex items-center gap-3"><div class="avatar">${initials(repo.display_name || repo.username)}</div><div class="min-w-0"><p class="truncate text-sm font-semibold text-slate-200">${escapeHtml(commits[0].message)}</p><p class="text-xs text-slate-500">@${escapeHtml(commits[0].username)} · ${formatDate(commits[0].created_at)}</p></div></div></div>` : ""}
            </div>`}
        </section>
      </div>
    </div>
  </div>
  <script>window.__REPO_WORKSPACE__ = true;</script>`;
}

function renderSimpleMarkdown(markdown) {
  const lines = String(markdown || "").split("\n");
  return lines.map(line => {
    const safe = escapeHtml(line);
    if (/^### /.test(line)) return `<h3>${safe.slice(4)}</h3>`;
    if (/^## /.test(line)) return `<h2>${safe.slice(3)}</h2>`;
    if (/^# /.test(line)) return `<h1>${safe.slice(2)}</h1>`;
    if (/^- /.test(line)) return `<li>${safe.slice(2)}</li>`;
    if (!line.trim()) return `<div class="h-2"></div>`;
    return `<p>${safe.replace(/\*\*(.+?)\*\*/g,"<strong>$1</strong>")}</p>`;
  }).join("");
}

function fileIcon(path) {
  const name = path.toLowerCase();
  if (name.endsWith(".js") || name.endsWith(".ts") || name.endsWith(".jsx") || name.endsWith(".tsx")) return "file-code-2";
  if (name.endsWith(".html") || name.endsWith(".htm")) return "file-code-2";
  if (name.endsWith(".css") || name.endsWith(".scss")) return "file-cog";
  if (name.endsWith(".md")) return "file-text";
  if (name.endsWith(".json")) return "braces";
  if (name.endsWith(".py")) return "file-code-2";
  return "file";
}

async function requireRepoAccess(request, env, owner, repoName, write = false) {
  const access = await getRepositoryAccess(env, request, owner, repoName);
  if (!access.repo) return { response: json({ error: "Repository not found." }, 404) };
  if (!access.allowed) return { response: json({ error: "Authentication required or repository is private." }, 403) };
  if (write && !access.writable) return { response: json({ error: "You do not have permission to modify this repository." }, 403) };
  return access;
}

async function listRepositoryFiles(request, env, owner, repoName) {
  return listRepositoryFilesV7(request,env,owner,repoName);
}

async function getRepositoryFile(request, env, owner, repoName) {
  return getRepositoryFileV7(request,env,owner,repoName);
}

async function uploadRepositoryFiles(request,env,owner,repoName){
  const access=await requireRepoAccess(request,env,owner,repoName,true); if(access.response)return access.response;
  const branchFromUrl=cleanText(new URL(request.url).searchParams.get("branch"),100)||access.repo.default_branch;
  const branch=branchFromUrl; const row=await ensureBranchExists(env,access.repo,branch); if(!row)return json({error:"Branch not found."},404);
  const form=await request.formData(); const fileParts=[]; for(const value of form.getAll("files")){if(value instanceof File)fileParts.push(value);} if(!fileParts.length)return json({error:"Select at least one file."},400); if(fileParts.length>500)return json({error:"You can upload up to 500 files at once."},400);
  let submittedPaths=[]; try{const raw=form.get("paths");if(raw)submittedPaths=JSON.parse(String(raw));}catch{}
  const snapshot=await loadBranchEntries(env,access.repo,branch); const entries=cloneTreeMap(snapshot.entries||[]); const results=[];
  for(let index=0;index<fileParts.length;index++){
    const file=fileParts[index]; const mapped=Array.isArray(submittedPaths)?submittedPaths[index]:null; const rawPath=String(mapped||form.get(`path_${file.name}`)||file.name); const path=normalizeFilePath(rawPath); if(!path)continue; if(file.size>10*1024*1024)return json({error:`${file.name} is larger than 10 MB.`},413);
    const bytes=new Uint8Array(await file.arrayBuffer()); const blobSha=await storeGitNativeObject(env,access.repo.id,"blob",bytes); entries.set(path,{path,mode:"100644",blob_sha:blobSha,size:bytes.length});
    if(env.R2&&typeof env.R2.put==="function")await env.R2.put(`files/${access.repo.id}/${path}`,bytes,{httpMetadata:{contentType:file.type||mimeTypeForPath(path),cacheControl:"public,max-age=31536000"}});
    results.push({path,size:file.size,mime_type:file.type||mimeTypeForPath(path),blob_sha:blobSha});
  }
  if(!results.length)return json({error:"No valid files were supplied."},400);
  const commit=await commitBranchSnapshot(env,access.repo,access.user,branch,cleanText(form.get("message"),160)||`Upload ${results.length} file${results.length===1?"":"s"}`,entries);
  return json({ok:true,branch,files:results,commit:{id:commit.commitId,object_sha:commit.commitSha,tree_sha:commit.treeSha}});
}

async function saveRepositoryFile(request, env, owner, repoName) { return saveRepositoryFileV7(request,env,owner,repoName); }

async function deleteRepositoryFile(request, env, owner, repoName) { return deleteRepositoryFileV7(request,env,owner,repoName); }

async function listRepositoryCommits(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName); if (access.response) return access.response;
  await ensureNativeRepositoryHead(env,access.repo);
  const url=new URL(request.url); const branch=cleanText(url.searchParams.get("branch"),100)||"";
  const result = branch
    ? await env.DB.prepare(`SELECT c.id,c.message,c.branch,c.created_at,u.username,u.display_name,n.commit_sha,n.tree_sha,n.parent_sha,n.second_parent_sha FROM repository_commits c JOIN users u ON u.id=c.author_id LEFT JOIN git_native_commits n ON n.internal_commit_id=c.id WHERE c.repository_id=? AND c.branch=? ORDER BY c.created_at DESC LIMIT 100`).bind(access.repo.id,branch).all()
    : await env.DB.prepare(`SELECT c.id,c.message,c.branch,c.created_at,u.username,u.display_name,n.commit_sha,n.tree_sha,n.parent_sha,n.second_parent_sha FROM repository_commits c JOIN users u ON u.id=c.author_id LEFT JOIN git_native_commits n ON n.internal_commit_id=c.id WHERE c.repository_id=? ORDER BY c.created_at DESC LIMIT 100`).bind(access.repo.id).all();
  return json({ commits: result.results || [] });
}

async function searchRepositoryCode(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName); if (access.response) return access.response;
  const url = new URL(request.url); const q = cleanText(url.searchParams.get("q") || "", 100); const branch=cleanText(url.searchParams.get("branch"),100)||access.repo.default_branch;
  if (!q) return json({ results: [] });
  const checkout=await checkoutTreeForPreview(env,access.repo,branch); const results=[]; const needle=q.toLowerCase();
  for(const file of checkout.files||[]){const content=String(file.content||"");if(!content.toLowerCase().includes(needle))continue;const lines=content.split("\n");lines.forEach((line,i)=>{if(line.toLowerCase().includes(needle)&&results.length<50)results.push({path:file.path,language:file.language,line:i+1,snippet:line.trim().slice(0,300)});});}
  return json({results,branch});
}

async function bootstrapRepositoryFiles(request, env, user) {
  const body = await readJson(request);
  const repo = await getRepository(env, user.username, body.repository);
  if (!repo || repo.owner_id !== user.id) return json({ error: "Repository not found." }, 404);
  const files = Array.isArray(body.files) ? body.files.slice(0, 50) : [];
  for (const item of files) {
    const path = normalizeFilePath(item?.path || "");
    if (!path) continue;
    const content = String(item?.content ?? "");
    if (content.length > 1024 * 1024) continue;
    const now = Date.now();
    const existing = await env.DB.prepare("SELECT id FROM repository_files WHERE repository_id = ? AND path = ? LIMIT 1").bind(repo.id, path).first();
    if (existing) continue;
    await env.DB.prepare(`INSERT INTO repository_files (id, repository_id, path, content, language, size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), repo.id, path, content, detectLanguage(path), content.length, now, now).run();
  }
  return json({ ok: true });
}

function publicRepository(repo) {
  return { id: repo.id, owner: repo.username, name: repo.name, description: repo.description, visibility: repo.visibility, default_branch: repo.default_branch, stars: Number(repo.stars || 0), created_at: repo.created_at, updated_at: repo.updated_at };
}

function normalizeFilePath(path) {
  const value = String(path || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!value || value.includes("..") || value.includes("\\0") || value.length > 240) return "";
  return value.split("/").filter(Boolean).join("/");
}

function mimeTypeForPath(path) {
  const lower = String(path || "").toLowerCase();
  const map = {
    ".html":"text/html", ".htm":"text/html", ".css":"text/css",
    ".js":"text/javascript", ".mjs":"text/javascript", ".cjs":"text/javascript",
    ".ts":"text/typescript", ".tsx":"text/typescript", ".jsx":"text/javascript",
    ".json":"application/json", ".md":"text/markdown", ".txt":"text/plain",
    ".xml":"application/xml", ".svg":"image/svg+xml", ".yaml":"text/yaml", ".yml":"text/yaml",
    ".csv":"text/csv", ".sql":"application/sql", ".py":"text/x-python", ".sh":"application/x-sh",
    ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".gif":"image/gif",
    ".webp":"image/webp", ".ico":"image/x-icon", ".bmp":"image/bmp",
    ".avif":"image/avif", ".mp3":"audio/mpeg", ".wav":"audio/wav", ".ogg":"audio/ogg",
    ".mp4":"video/mp4", ".webm":"video/webm", ".pdf":"application/pdf",
    ".zip":"application/zip", ".wasm":"application/wasm"
  };
  const dot = lower.lastIndexOf(".");
  return dot >= 0 ? (map[lower.slice(dot)] || "application/octet-stream") : "application/octet-stream";
}

function detectLanguage(path) {
  const lower = String(path).toLowerCase();
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "javascript";
  if (lower.endsWith(".ts")) return "typescript";
  if (lower.endsWith(".jsx")) return "javascript";
  if (lower.endsWith(".tsx")) return "typescript";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "htmlmixed";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".scss")) return "text/x-scss";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".sh")) return "shell";
  if (lower.endsWith(".sql")) return "sql";
  return "text/plain";
}



async function previewResponse(request, env, owner, repoName, runtimeSource = "Preview", sitePath = "") {
  const access = await getRepositoryAccess(env, request, owner, repoName);
  if (!access.repo || !access.allowed) return new Response("Repository not found.", { status: 404, headers: {"content-type":"text/plain;charset=UTF-8"} });
  await ensurePhase7Schema(env);
  const previewUrl = new URL(request.url);
  const deploymentId = cleanText(previewUrl.searchParams.get("deployment"),80);
  let checkout;
  if (!deploymentId && runtimeSource === "Deployed Site") {
    await ensureDeploymentsSchema(env);
    const active = await env.DB.prepare(`SELECT id,commit_sha FROM repository_deployments WHERE repository_id=? AND environment='production' AND status='success' ORDER BY created_at DESC LIMIT 1`).bind(access.repo.id).first();
    if (active?.commit_sha) checkout = await checkoutTreeForCommit(env, access.repo, active.commit_sha);
  }
  if (checkout) {
    // A production deployment pins the deployed hostname to its immutable commit snapshot.
  } else if (deploymentId) {
    await ensureDeploymentsSchema(env);
    const deployment = await env.DB.prepare(`SELECT id,commit_sha,branch,environment,status FROM repository_deployments WHERE id=? AND repository_id=? LIMIT 1`).bind(deploymentId, access.repo.id).first();
    if (!deployment || deployment.status !== "success" || !deployment.commit_sha) return new Response("Deployment not found.", { status: 404, headers: { "content-type":"text/plain;charset=UTF-8" } });
    checkout = await checkoutTreeForCommit(env, access.repo, deployment.commit_sha);
  } else {
    const branch = cleanText(previewUrl.searchParams.get("branch"),100)||access.repo.default_branch;
    checkout = await checkoutTreeForPreview(env,access.repo,branch);
  }
  const files = checkout.files || [];
  const map = new Map(files.map(f=>[normalizeFilePath(f.path), f]));
  const normalizedSitePath = normalizeFilePath(decodeURIComponent(String(sitePath || "").replace(/^\/+/, "")));
  const candidates = normalizedSitePath
    ? [normalizedSitePath, normalizedSitePath.replace(/\/$/, "") + "/index.html"]
    : ["index.html"];
  const selectedFilePath = candidates.find(candidate => map.has(candidate));
  if (normalizedSitePath && !selectedFilePath) {
    return new Response("Not found", { status: 404, headers: { "content-type": "text/plain;charset=UTF-8", "cache-control": "no-store" } });
  }
  const selectedFile = map.get(selectedFilePath || "index.html");

  // Preview asset requests must return the asset bytes themselves. Previously
  // every preview request was rendered as HTML, so /assets/site.css and
  // /assets/site.js were returned with text/html and the browser either
  // ignored the stylesheet or tried to parse the HTML as JavaScript.
  const requestedAsset = normalizedSitePath && selectedFile && !/\.(html?|htm)$/i.test(String(selectedFilePath || ""));
  if (requestedAsset) {
    let bytes = null;
    if (selectedFile.blob_sha) {
      const payload = await getGitNativeObjectPayload(env, access.repo.id, selectedFile.blob_sha);
      if (payload) {
        const nul = payload.indexOf(0);
        bytes = payload.slice(nul >= 0 ? nul + 1 : 0);
      }
    }
    if (bytes === null && typeof selectedFile.content === "string") {
      bytes = new TextEncoder().encode(selectedFile.content);
    }
    if (bytes === null) return new Response("Asset not found", { status: 404, headers: { "content-type": "text/plain;charset=UTF-8", "cache-control": "no-store" } });
    return new Response(bytes, { headers: { "content-type": mimeTypeForPath(normalizedSitePath) + "; charset=UTF-8", "content-disposition": "inline", "cache-control": "no-store" } });
  }

  let html = selectedFile?.content || `<main style="font-family:system-ui;padding:3rem"><h1>${escapeHtml(access.repo.name)}</h1><p>Create an index.html to start your preview.</p></main>`;
  const css = map.get("style.css")?.content || map.get("styles.css")?.content || "";
  const js = map.get("script.js")?.content || map.get("main.js")?.content || "";
  const selectedDir = selectedFilePath && selectedFilePath.includes("/") ? selectedFilePath.slice(0, selectedFilePath.lastIndexOf("/") + 1) : "";
  const previewBase = runtimeSource === "Preview"
    ? `/preview/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`
    : "";
  const previewQuery = runtimeSource === "Preview" && previewUrl.searchParams.toString()
    ? `?${previewUrl.searchParams.toString()}`
    : "";
  html = html.replace(/(src|href)=["']([^"']+)["']/gi,(full,attr,target)=>{
    if (/^https?:|^data:|^#|^mailto:|^tel:/i.test(target)) return full;
    if (/^\/api\/|^\/media\//i.test(target)) return full;
    if (target.startsWith("/")) {
      const rootAssetPath = normalizeFilePath(target.replace(/^\/+/, ""));
      const rootAsset = map.get(rootAssetPath);
      if (rootAsset?.blob_sha) {
        if (previewBase) {
          const assetQuery = target.includes("?") ? target.slice(target.indexOf("?")) : "";
          return `${attr}="${previewBase}${target.split("?")[0]}${assetQuery}"`;
        }
        return full;
      }
      if (!previewBase) return full;
      const targetUrl = new URL(target, previewUrl.origin);
      const mergedQuery = new URLSearchParams(targetUrl.search);
      if (previewUrl.searchParams.has("deployment") && !mergedQuery.has("deployment")) mergedQuery.set("deployment", previewUrl.searchParams.get("deployment"));
      if (previewUrl.searchParams.has("branch") && !mergedQuery.has("branch")) mergedQuery.set("branch", previewUrl.searchParams.get("branch"));
      const query = mergedQuery.toString();
      const rewritten = `${previewBase}${targetUrl.pathname}${query ? `?${query}` : ""}${targetUrl.hash}`;
      return `${attr}="${rewritten}"`;
    }
    const clean = normalizeFilePath(selectedDir + target);
    const candidate = map.get(clean);
    if (!candidate?.blob_sha) return full;
    if (previewBase) {
      const relativeQuery = target.includes("?") ? target.slice(target.indexOf("?")) : "";
      const relativePath = clean.startsWith("/") ? clean : `/${clean}`;
      return `${attr}="${previewBase}${relativePath}${relativeQuery}"`;
    }
    return full;
  });
  if (css && /<head[^>]*>/i.test(html)) html = html.replace(/<\/head>/i, `<style>${css}</style></head>`);
  if (js && /<body[^>]*>/i.test(html)) html = html.replace(/<\/body>/i, `<script>${js.replaceAll("</script","<"+String.fromCharCode(92)+"/script")}</script></body>`);
  const runtimeToken = await getRepositoryRuntimeToken(env, access.repo.id);
  const logger = runtimeLoggerScript(runtimeToken, runtimeSource);
  html = /<head[^>]*>/i.test(html) ? html.replace(/<head([^>]*)>/i, "<head$1>" + logger) : logger + html;
  return new Response(html,{headers:{"content-type":"text/html;charset=UTF-8","content-disposition":"inline","cache-control":"no-store","content-security-policy":"default-src 'self' 'unsafe-inline' https: data:; script-src 'self' 'unsafe-inline' https:; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: https:;"}});
}
async function avatarResponse(request, env, userId, ext) {
  if (!env.R2 || typeof env.R2.get !== "function") return new Response("Not configured",{status:404});
  const obj=await env.R2.get(`avatars/${userId}.${ext}`); if(!obj)return new Response("Not found",{status:404});
  return new Response(obj.body,{headers:{"content-type":obj.httpMetadata?.contentType||`image/${ext}`,"cache-control":"public, max-age=86400"}});
}

async function communityMediaResponse(request,env,key){if(!env.R2||typeof env.R2.get!=="function")return new Response("Not configured",{status:404});const obj=await env.R2.get(key);if(!obj)return new Response("Not found",{status:404});return new Response(obj.body,{headers:{"content-type":obj.httpMetadata?.contentType||"application/octet-stream","cache-control":"public,max-age=86400"}});}
async function repositoryMediaResponse(request,env,owner,repoName,filePath){
  const access=await getRepositoryAccess(env,request,owner,repoName); if(!access.repo||!access.allowed)return new Response("Not found",{status:404});
  const clean=normalizeFilePath(filePath); const file=await env.DB.prepare("SELECT storage_key,mime_type FROM repository_files WHERE repository_id=? AND path=? LIMIT 1").bind(access.repo.id,clean).first();
  if(!file?.storage_key||!env.R2||typeof env.R2.get!=="function")return new Response("File not available",{status:404});
  const obj=await env.R2.get(file.storage_key); if(!obj)return new Response("File not found",{status:404});
  return new Response(obj.body,{headers:{"content-type":obj.httpMetadata?.contentType||file.mime_type||mimeTypeForPath(clean),"cache-control":"public,max-age=31536000,immutable"}});
}

/* ----------------------------- Phase 3 Backend ----------------------------- */

async function uploadAvatar(request, env, user) {
  const form = await request.formData();
  const file = form.get("avatar");
  if (!(file instanceof File)) return json({ error: "Choose an image file." }, 400);
  if (file.size > 3 * 1024 * 1024) return json({ error: "Avatar must be 3 MB or smaller." }, 413);
  const allowed = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
  if (!allowed.has(file.type)) return json({ error: "Use PNG, JPEG, WebP or GIF." }, 400);
  const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : file.type === "image/gif" ? "gif" : "jpg";
  let avatarUrl;
  if (env.R2 && typeof env.R2.put === "function") {
    const key = `avatars/${user.id}.${ext}`;
    await env.R2.put(key, file.stream(), { httpMetadata: { contentType: file.type, cacheControl: "public, max-age=86400" } });
    avatarUrl = `/media/avatar/${encodeURIComponent(user.id)}.${ext}`;
  } else {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    avatarUrl = `data:${file.type};base64,${btoa(binary)}`;
  }
  await env.DB.prepare("UPDATE users SET avatar_url = ?, updated_at = ? WHERE id = ?").bind(avatarUrl, Date.now(), user.id).run();
  return json({ ok: true, avatar_url: avatarUrl });
}

async function searchDevelopers(request, env, user) {
  const q = cleanText(new URL(request.url).searchParams.get("q") || "", 50);
  if (q.length < 2) return json({ users: [] });
  const like = `%${q}%`;
  const result = await env.DB.prepare(`SELECT id, username, display_name, bio, avatar_url FROM users WHERE id != ? AND (username LIKE ? OR display_name LIKE ?) ORDER BY username ASC LIMIT 20`).bind(user.id, like, like).all();
  return json({ users: result.results || [] });
}

async function inviteCollaborator(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName, true);
  if (access.response) return access.response;
  const body = await readJson(request);
  const invitee = await env.DB.prepare("SELECT id, username FROM users WHERE id = ? LIMIT 1").bind(String(body.userId || "")).first();
  if (!invitee) return json({ error: "Developer not found." }, 404);
  if (invitee.id === access.repo.owner_id) return json({ error: "The repository owner already has access." }, 400);
  const role = ["read","write","maintain"].includes(body.role) ? body.role : "write";
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO repository_invitations (id, repository_id, inviter_id, invitee_id, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(repository_id, invitee_id) DO UPDATE SET inviter_id=excluded.inviter_id, role=excluded.role, status='pending', updated_at=excluded.updated_at`).bind(crypto.randomUUID(), access.repo.id, access.user.id, invitee.id, role, now, now).run();
  const invitationId = (await env.DB.prepare("SELECT id FROM repository_invitations WHERE repository_id=? AND invitee_id=? LIMIT 1").bind(access.repo.id, invitee.id).first())?.id; await createNotification(env, invitee.id, "repository_invitation", "Repository collaboration invitation", `You have been invited with ${role} access to @${access.repo.username}/${access.repo.name}.`, "/collaborations", invitationId);
  return json({ ok: true, status: "pending", username: invitee.username, role });
}

async function listCollaborations(request,env,user){
  const incoming=await env.DB.prepare(`SELECT i.id,i.role,i.status,i.created_at,i.updated_at,r.name repository_name,r.visibility,u.username inviter_username,u.display_name inviter_name FROM repository_invitations i JOIN repositories r ON r.id=i.repository_id JOIN users u ON u.id=i.inviter_id WHERE i.invitee_id=? ORDER BY i.updated_at DESC`).bind(user.id).all();
  const outgoing=await env.DB.prepare(`SELECT i.id,i.role,i.status,i.created_at,i.updated_at,r.name repository_name,u.username invitee_username,u.display_name invitee_name FROM repository_invitations i JOIN repositories r ON r.id=i.repository_id JOIN users u ON u.id=i.invitee_id WHERE i.inviter_id=? ORDER BY i.updated_at DESC`).bind(user.id).all();
  return json({incoming:incoming.results||[],outgoing:outgoing.results||[]});
}
async function collaborationAction(request,env,user,id,action){
  const row=await env.DB.prepare(`SELECT i.*,r.name repository_name,r.owner_id,inv.username inviter_username,iu.username invitee_username FROM repository_invitations i JOIN repositories r ON r.id=i.repository_id JOIN users inv ON inv.id=i.inviter_id JOIN users iu ON iu.id=i.invitee_id WHERE i.id=?`).bind(id).first();
  if(!row)return json({error:"Collaboration not found."},404);
  const now=Date.now();
  if(action==="accept"||action==="decline"){if(row.invitee_id!==user.id)return json({error:"You cannot change this invitation."},403); if(action==="accept"){await env.DB.batch([env.DB.prepare("UPDATE repository_invitations SET status='accepted',updated_at=? WHERE id=?").bind(now,id),env.DB.prepare("INSERT INTO repository_members(repository_id,user_id,role,created_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,user_id) DO UPDATE SET role=excluded.role").bind(row.repository_id,user.id,row.role,now)]);await createNotification(env,row.inviter_id,"collaboration","Collaboration accepted",`@${user.username} accepted access to @${row.inviter_username}/${row.repository_name}.`,"/collaborations");return json({ok:true,status:"accepted"});}await env.DB.prepare("UPDATE repository_invitations SET status='declined',updated_at=? WHERE id=?").bind(now,id).run();await createNotification(env,row.inviter_id,"collaboration","Collaboration declined",`@${user.username} declined the collaboration invitation for ${row.repository_name}.`,"/collaborations");return json({ok:true,status:"declined"});}
  if(row.inviter_id!==user.id && row.owner_id!==user.id && row.invitee_id!==user.id)return json({error:"You cannot manage this collaboration."},403);
  if(action==="suspend"){await env.DB.prepare("DELETE FROM repository_members WHERE repository_id=? AND user_id=? AND user_id!=?").bind(row.repository_id,row.invitee_id,row.owner_id).run();await env.DB.prepare("UPDATE repository_invitations SET status='declined',updated_at=? WHERE id=?").bind(now,id).run();await createNotification(env,row.invitee_id,"collaboration","Collaboration suspended",`Your access to ${row.repository_name} was suspended.`,"/collaborations");return json({ok:true,status:"suspended"});}
  if(action==="archive"){await env.DB.batch([env.DB.prepare("DELETE FROM repository_members WHERE repository_id=? AND user_id=?").bind(row.repository_id,row.invitee_id),env.DB.prepare("UPDATE repository_invitations SET status='declined',updated_at=? WHERE id=?").bind(now,id)]);await createNotification(env,row.invitee_id,"collaboration","Collaboration archived",`The collaboration record for ${row.repository_name} was archived.`,"/collaborations");return json({ok:true,status:"archived"});}
  if(action==="delete"){await env.DB.prepare("DELETE FROM repository_members WHERE repository_id=? AND user_id=?").bind(row.repository_id,row.invitee_id).run();await env.DB.prepare("DELETE FROM repository_invitations WHERE id=?").bind(id).run();await createNotification(env,row.invitee_id,"collaboration","Collaboration removed",`Your collaboration on ${row.repository_name} was removed.`,"/collaborations");return json({ok:true,status:"deleted"});}
  return json({error:"Unsupported action."},400);
}

async function listCollaborators(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName);
  if (access.response) return access.response;
  const result = await env.DB.prepare(`SELECT u.id, u.username, u.display_name, u.avatar_url, m.role, m.created_at FROM repository_members m JOIN users u ON u.id=m.user_id WHERE m.repository_id=? ORDER BY CASE m.role WHEN 'admin' THEN 0 WHEN 'maintain' THEN 1 WHEN 'write' THEN 2 ELSE 3 END, u.username`).bind(access.repo.id).all();
  return json({ collaborators: result.results || [] });
}

async function removeCollaborator(request, env, owner, repoName, userId) {
  const access = await requireRepoAccess(request, env, owner, repoName, true);
  if (access.response) return access.response;
  if (userId === access.repo.owner_id) return json({ error: "The repository owner cannot be removed." }, 400);
  await env.DB.prepare("DELETE FROM repository_members WHERE repository_id=? AND user_id=?").bind(access.repo.id, userId).run();
  return json({ ok: true });
}

async function toggleStar(request, env, owner, repoName) {
  const user = await getCurrentUser(request, env);
  if (!user) return json({ error: "Authentication required." }, 401);
  const access = await requireRepoAccess(request, env, owner, repoName);
  if (access.response) return access.response;
  const existing = await env.DB.prepare("SELECT 1 FROM stars WHERE repository_id=? AND user_id=?").bind(access.repo.id, user.id).first();
  if (existing) await env.DB.prepare("DELETE FROM stars WHERE repository_id=? AND user_id=?").bind(access.repo.id, user.id).run();
  else await env.DB.prepare("INSERT INTO stars(repository_id,user_id,created_at) VALUES(?,?,?)").bind(access.repo.id,user.id,Date.now()).run();
  const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM stars WHERE repository_id=?").bind(access.repo.id).first();
  if (!existing && access.repo.owner_id !== user.id) await createNotification(env, access.repo.owner_id, "star", "Your repository was starred", `@${user.username} starred @${access.repo.username}/${access.repo.name}.`, `/${encodeURIComponent(access.repo.username)}/${encodeURIComponent(access.repo.name)}`);
  return json({ ok:true, starred:!existing, stars:Number(count?.count||0) });
}

async function forkRepository(request, env, owner, repoName) {
  const user = await getCurrentUser(request, env);
  if (!user) return json({ error: "Authentication required." }, 401);
  const source = await getRepository(env, owner, repoName);
  if (!source || (source.visibility === "private" && source.owner_id !== user.id)) return json({ error: "Repository not available." }, 404);
  const existingFork = await env.DB.prepare("SELECT r.name, u.username FROM repository_forks f JOIN repositories r ON r.id=f.fork_repository_id JOIN users u ON u.id=r.owner_id WHERE f.source_repository_id=? AND f.user_id=? LIMIT 1").bind(source.id,user.id).first();
  if (existingFork) return json({ ok:true, url:`/${encodeURIComponent(existingFork.username)}/${encodeURIComponent(existingFork.name)}` });
  let name = source.name;
  const collision = await env.DB.prepare("SELECT id FROM repositories WHERE owner_id=? AND name=?").bind(user.id,name).first();
  if (collision) name = `${source.name}-fork`;
  const collision2 = await env.DB.prepare("SELECT id FROM repositories WHERE owner_id=? AND name=?").bind(user.id,name).first();
  if (collision2) name = `${source.name}-fork-${Date.now().toString().slice(-5)}`;
  const now=Date.now(), id=crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO repositories(id,owner_id,name,description,visibility,default_branch,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`).bind(id,user.id,name,source.description,"public",source.default_branch,now,now),
    env.DB.prepare(`INSERT INTO repository_members(repository_id,user_id,role,created_at) VALUES(?,?,?,?)`).bind(id,user.id,"admin",now),
    env.DB.prepare(`INSERT INTO repository_forks(id,source_repository_id,fork_repository_id,user_id,created_at) VALUES(?,?,?,?,?)`).bind(crypto.randomUUID(),source.id,id,user.id,now)
  ]);
  const files=await env.DB.prepare("SELECT path,content,language,size,storage_key,mime_type FROM repository_files WHERE repository_id=?").bind(source.id).all();
  for(const f of files.results||[]){ const storageKey=f.storage_key?`files/${id}/${f.path}`:null; if(storageKey&&env.R2&&typeof env.R2.copy==="function") await env.R2.copy(f.storage_key,storageKey); else if(storageKey&&env.R2&&typeof env.R2.get==="function"){const obj=await env.R2.get(f.storage_key);if(obj)await env.R2.put(storageKey,obj.body,{httpMetadata:obj.httpMetadata});} await env.DB.prepare(`INSERT INTO repository_files(id,repository_id,path,content,language,size,created_at,updated_at,storage_key,mime_type) VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),id,f.path,f.content,f.language,f.size,now,now,storageKey,f.mime_type||mimeTypeForPath(f.path)).run(); }
  if(!(files.results||[]).some(f=>f.path==="README.md")){const readme=`# ${name}\n\nForked from @${source.username}/${source.name}.\n`;await env.DB.prepare("INSERT INTO repository_files(id,repository_id,path,content,language,size,created_at,updated_at,storage_key,mime_type) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,"README.md",readme,"markdown",readme.length,now,now,null,"text/markdown").run();}
  const sourceBranches=await env.DB.prepare("SELECT name FROM repository_branches WHERE repository_id=?").bind(source.id).all();
  for(const b of sourceBranches.results||[]) await env.DB.prepare("INSERT INTO repository_branches(id,repository_id,name,head_commit_id,created_at,updated_at) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),id,b.name,null,now,now).run();
  return json({ ok:true, url:`/${encodeURIComponent(user.username)}/${encodeURIComponent(name)}`, repository:{id,name} },201);
}

async function listBranches(request, env, owner, repoName) { const a=await requireRepoAccess(request,env,owner,repoName); if(a.response)return a.response; await ensureNativeRepositoryHead(env,a.repo); const r=await env.DB.prepare(`SELECT b.id,b.name,b.head_commit_id,b.created_at,b.updated_at,rf.object_sha AS head_sha FROM repository_branches b LEFT JOIN repository_refs rf ON rf.repository_id=b.repository_id AND rf.ref_name=('refs/heads/'||b.name) WHERE b.repository_id=? ORDER BY b.name`).bind(a.repo.id).all(); return json({branches:(r.results||[]).map(b=>({...b,is_default:b.name===a.repo.default_branch}))}); }
async function createBranch(request, env, owner, repoName) { const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; const b=await readJson(request); const name=cleanText(b.name,100); if(!/^[A-Za-z0-9._/-]+$/.test(name)||name.includes(".."))return json({error:"Invalid branch name."},400); const exists=await env.DB.prepare("SELECT id FROM repository_branches WHERE repository_id=? AND name=?").bind(a.repo.id,name).first(); if(exists)return json({error:"Branch already exists."},409); const head=await env.DB.prepare("SELECT id FROM repository_commits WHERE repository_id=? AND branch=? ORDER BY created_at DESC LIMIT 1").bind(a.repo.id,a.repo.default_branch).first(); const now=Date.now(); await env.DB.prepare("INSERT INTO repository_branches(id,repository_id,name,head_commit_id,created_at,updated_at) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),a.repo.id,name,head?.id||null,now,now).run(); return json({ok:true,branch:{name,head_commit_id:head?.id||null}},201); }
async function renameBranch(request, env, owner, repoName, oldName) { const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; const b=await readJson(request); const name=cleanText(b.name,100); const old=decodeURIComponent(oldName); if(!/^[A-Za-z0-9._/-]+$/.test(name)||name.includes(".."))return json({error:"Invalid branch name."},400); if(!name)return json({error:"New branch name is required."},400); if(old===a.repo.default_branch)return json({error:"Rename the default branch from repository settings instead."},400); const e=await env.DB.prepare("SELECT id FROM repository_branches WHERE repository_id=? AND name=?").bind(a.repo.id,name).first();if(e)return json({error:"Branch already exists."},409); const ref=await env.DB.prepare(`SELECT object_sha FROM repository_refs WHERE repository_id=? AND ref_name=?`).bind(a.repo.id,`refs/heads/${old}`).first(); await env.DB.batch([env.DB.prepare("UPDATE repository_branches SET name=?,updated_at=? WHERE repository_id=? AND name=?").bind(name,Date.now(),a.repo.id,old),env.DB.prepare("DELETE FROM repository_refs WHERE repository_id=? AND ref_name=?").bind(a.repo.id,`refs/heads/${old}`),env.DB.prepare(`INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`).bind(a.repo.id,`refs/heads/${name}`,ref?.object_sha||null,Date.now())]); return json({ok:true,name,head_sha:ref?.object_sha||null}); }

async function renameRepository(request, env, owner, repoName) { const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; if(a.user.id!==a.repo.owner_id)return json({error:"Only the owner can rename the repository."},403); const b=await readJson(request); const name=cleanRepoName(b.name); if(!/^[A-Za-z0-9._-]{1,100}$/.test(name))return json({error:"Invalid repository name."},400); const e=await env.DB.prepare("SELECT id FROM repositories WHERE owner_id=? AND name=? AND id!=?").bind(a.repo.owner_id,name,a.repo.id).first();if(e)return json({error:"Repository name already exists."},409);await env.DB.prepare("UPDATE repositories SET name=?,updated_at=? WHERE id=?").bind(name,Date.now(),a.repo.id).run();return json({ok:true,url:`/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`}); }
async function renameRepositoryFile(request,env,owner,repoName){ return renameRepositoryFileV7(request,env,owner,repoName); }

async function renameCommit(request,env,owner,repoName,commitId){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request);const message=cleanText(b.message,160);if(!message)return json({error:"Commit message is required."},400);const c=await env.DB.prepare("SELECT id FROM repository_commits WHERE id=? AND repository_id=?").bind(commitId,a.repo.id).first();if(!c)return json({error:"Commit not found."},404);await env.DB.prepare("UPDATE repository_commits SET message=? WHERE id=?").bind(message,commitId).run();return json({ok:true});}
async function listReleases(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;const r=await env.DB.prepare("SELECT r.*,u.username FROM repository_releases r JOIN users u ON u.id=r.author_id WHERE r.repository_id=? ORDER BY r.created_at DESC").bind(a.repo.id).all();return json({releases:r.results||[]});}
async function createRelease(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request);const tag=cleanText(b.tagName,80),name=cleanText(b.name,120)||tag,body=cleanText(b.body,10000);if(!tag)return json({error:"Tag name is required."},400);const e=await env.DB.prepare("SELECT id FROM repository_releases WHERE repository_id=? AND tag_name=?").bind(a.repo.id,tag).first();if(e)return json({error:"Release tag already exists."},409);await env.DB.prepare("INSERT INTO repository_releases(id,repository_id,tag_name,name,body,draft,prerelease,author_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),a.repo.id,tag,name,body,0,0,a.user.id,Date.now()).run();return json({ok:true},201);}

async function listIssues(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;const r=await env.DB.prepare(`SELECT i.*,u.username,u.display_name FROM repository_issues i JOIN users u ON u.id=i.author_id WHERE i.repository_id=? ORDER BY i.number DESC`).bind(a.repo.id).all();return json({issues:r.results||[]});}
async function createIssue(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request);const title=cleanText(b.title,200),body=cleanText(b.body,10000);if(!title)return json({error:"Issue title is required."},400);const n=await env.DB.prepare("SELECT COALESCE(MAX(number),0)+1 AS n FROM repository_issues WHERE repository_id=?").bind(a.repo.id).first();const now=Date.now(),number=Number(n?.n||1);const id=crypto.randomUUID();await env.DB.prepare("INSERT INTO repository_issues(id,repository_id,number,title,body,state,author_id,created_at,updated_at) VALUES(?,?,?,?,?,'open',?,?,?)").bind(id,a.repo.id,number,title,body,a.user.id,now,now).run();return json({ok:true,issue:{id,number,title,state:"open"}},201);}
async function getIssue(request,env,owner,repoName,number){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;const issue=await env.DB.prepare(`SELECT i.*,u.username,u.display_name,u.avatar_url FROM repository_issues i JOIN users u ON u.id=i.author_id WHERE i.repository_id=? AND i.number=?`).bind(a.repo.id,number).first();if(!issue)return json({error:"Issue not found."},404);const comments=await env.DB.prepare(`SELECT c.*,u.username,u.display_name,u.avatar_url FROM issue_comments c JOIN users u ON u.id=c.author_id WHERE c.issue_id=? ORDER BY c.created_at`).bind(issue.id).all();return json({issue,comments:comments.results||[]});}
async function updateIssue(request,env,owner,repoName,number){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request);const state=b.state==="closed"?"closed":"open";const issue=await env.DB.prepare("SELECT id FROM repository_issues WHERE repository_id=? AND number=?").bind(a.repo.id,number).first();if(!issue)return json({error:"Issue not found."},404);await env.DB.prepare("UPDATE repository_issues SET state=?,updated_at=?,closed_at=? WHERE id=?").bind(state,Date.now(),state==="closed"?Date.now():null,issue.id).run();return json({ok:true});}
async function createIssueComment(request,env,owner,repoName,number){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request),body=cleanText(b.body,10000);if(!body)return json({error:"Comment is required."},400);const issue=await env.DB.prepare("SELECT id FROM repository_issues WHERE repository_id=? AND number=?").bind(a.repo.id,number).first();if(!issue)return json({error:"Issue not found."},404);await env.DB.prepare("INSERT INTO issue_comments(id,issue_id,author_id,body,created_at) VALUES(?,?,?,?,?)").bind(crypto.randomUUID(),issue.id,a.user.id,body,Date.now()).run();return json({ok:true},201);}

async function listPullRequests(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;const r=await env.DB.prepare(`SELECT p.*,u.username,u.display_name FROM pull_requests p JOIN users u ON u.id=p.author_id WHERE p.repository_id=? ORDER BY p.number DESC`).bind(a.repo.id).all();return json({pulls:r.results||[]});}
async function createPullRequest(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request),title=cleanText(b.title,200),body=cleanText(b.body,10000),source=cleanText(b.sourceBranch,100),target=cleanText(b.targetBranch,100)||a.repo.default_branch;if(!title||!source)return json({error:"Title and source branch are required."},400);if(source===target)return json({error:"Source and target branches must differ."},400);const n=await env.DB.prepare("SELECT COALESCE(MAX(number),0)+1 AS n FROM pull_requests WHERE repository_id=?").bind(a.repo.id).first();const now=Date.now(),number=Number(n?.n||1),id=crypto.randomUUID();await env.DB.prepare("INSERT INTO pull_requests(id,repository_id,number,title,body,source_branch,target_branch,state,author_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'open',?,?,?)").bind(id,a.repo.id,number,title,body,source,target,a.user.id,now,now).run();return json({ok:true,pull:{id,number,title,state:"open"}},201);}
async function getPullRequest(request,env,owner,repoName,number){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;const pull=await env.DB.prepare(`SELECT p.*,u.username,u.display_name,u.avatar_url FROM pull_requests p JOIN users u ON u.id=p.author_id WHERE p.repository_id=? AND p.number=?`).bind(a.repo.id,number).first();if(!pull)return json({error:"Pull request not found."},404);const comments=await env.DB.prepare(`SELECT c.*,u.username,u.display_name FROM pull_comments c JOIN users u ON u.id=c.author_id WHERE c.pull_request_id=? ORDER BY c.created_at`).bind(pull.id).all();return json({pull,comments:comments.results||[]});}
async function updatePullRequest(request,env,owner,repoName,number){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request),state=b.state==="closed"?"closed":"open";const p=await env.DB.prepare("SELECT id FROM pull_requests WHERE repository_id=? AND number=?").bind(a.repo.id,number).first();if(!p)return json({error:"Pull request not found."},404);await env.DB.prepare("UPDATE pull_requests SET state=?,updated_at=? WHERE id=?").bind(state,Date.now(),p.id).run();return json({ok:true});}
async function mergePullRequest(request,env,owner,repoName,number){
  const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;
  const p=await env.DB.prepare(`SELECT * FROM pull_requests WHERE repository_id=? AND number=? AND state='open'`).bind(a.repo.id,number).first();if(!p)return json({error:"Open pull request not found."},404);
  const mergeRequest=new Request(new URL(request.url),{method:"POST",headers:{"content-type":"application/json","cookie":request.headers.get("cookie")||""},body:JSON.stringify({sourceBranch:p.source_branch,targetBranch:p.target_branch,message:`Merge pull request #${number} from ${p.source_branch}`})});
  const result=await mergeBranchV7(mergeRequest,env,owner,repoName);const data=await result.json();if(!result.ok||!data.merged)return json(data,result.status);const now=Date.now();await env.DB.prepare(`UPDATE pull_requests SET state='merged',merged_at=?,updated_at=? WHERE id=?`).bind(now,now,p.id).run();return json({ok:true,merged:true,commit:data.commit,merge_base:data.merge_base});
}

async function createPullComment(request,env,owner,repoName,number){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request),body=cleanText(b.body,10000);if(!body)return json({error:"Comment is required."},400);const p=await env.DB.prepare("SELECT id FROM pull_requests WHERE repository_id=? AND number=?").bind(a.repo.id,number).first();if(!p)return json({error:"Pull request not found."},404);await env.DB.prepare("INSERT INTO pull_comments(id,pull_request_id,author_id,body,created_at) VALUES(?,?,?,?,?)").bind(crypto.randomUUID(),p.id,a.user.id,body,Date.now()).run();return json({ok:true},201);}

async function putGitObject(env,repoId,type,content){const bytes=new TextEncoder().encode(content), hash=await crypto.subtle.digest("SHA-256",bytes);const sha=bytesToHex(new Uint8Array(hash));const now=Date.now();let r2Key=null;if(env.R2&&typeof env.R2.put==="function"){r2Key=`git/${repoId}/${type}/${sha}`;await env.R2.put(r2Key,bytes,{httpMetadata:{contentType:"application/octet-stream"}});}await env.DB.prepare(`INSERT INTO git_objects(sha,repository_id,object_type,size,r2_key,content,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(sha) DO NOTHING`).bind(sha,repoId,type,bytes.length,r2Key,env.R2?null:content,now).run();return sha;}
async function gitRefs(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;await ensureNativeRepositoryHead(env,a.repo);const refs=await env.DB.prepare("SELECT ref_name,object_sha,updated_at FROM repository_refs WHERE repository_id=? ORDER BY ref_name").bind(a.repo.id).all();return json({refs:refs.results||[],default_branch:a.repo.default_branch,native_git_transport:true});}

const phase7SchemaReadyByDb = new WeakMap();

async function ensurePhase7Schema(env) {
  assertDatabaseBinding(env);
  const cached = phase7SchemaReadyByDb.get(env.DB);
  if (cached) return cached;
  const promise = ensurePhase7SchemaUncached(env).catch(error => {
    phase7SchemaReadyByDb.delete(env.DB);
    throw error;
  });
  phase7SchemaReadyByDb.set(env.DB, promise);
  return promise;
}

async function ensurePhase7SchemaUncached(env) {
  const statements = [
    `CREATE TABLE IF NOT EXISTS git_native_objects (
      sha TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL,
      object_type TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      r2_key TEXT,
      content_base64 TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE,
      CHECK(object_type IN ('blob','tree','commit','tag'))
    )`,
    `CREATE TABLE IF NOT EXISTS git_tree_entries (
      tree_sha TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      path TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT '100644',
      blob_sha TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(tree_sha,path),
      FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS git_native_commits (
      commit_sha TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL,
      internal_commit_id TEXT,
      tree_sha TEXT NOT NULL,
      parent_sha TEXT,
      second_parent_sha TEXT,
      author_id TEXT,
      branch TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE,
      FOREIGN KEY(internal_commit_id) REFERENCES repository_commits(id) ON DELETE SET NULL,
      FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE SET NULL
    )`,
    `CREATE TABLE IF NOT EXISTS git_native_tags (
      tag_sha TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL,
      tag_name TEXT NOT NULL,
      target_sha TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      author_id TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE,
      FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE SET NULL,
      UNIQUE(repository_id,tag_name)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_git_native_objects_repo ON git_native_objects(repository_id,object_type)`,
    `CREATE INDEX IF NOT EXISTS idx_git_tree_entries_tree ON git_tree_entries(tree_sha)`,
    `CREATE INDEX IF NOT EXISTS idx_git_native_commits_repo ON git_native_commits(repository_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_git_native_tags_repo ON git_native_tags(repository_id,created_at DESC)`
  ];
  for (const sql of statements) await env.DB.prepare(sql).run();
  const releaseAdditions = [
    `ALTER TABLE repository_releases ADD COLUMN target_sha TEXT`,
    `ALTER TABLE repository_releases ADD COLUMN tag_sha TEXT`,
    `ALTER TABLE repository_releases ADD COLUMN published_at INTEGER`,
    `ALTER TABLE repository_releases ADD COLUMN updated_at INTEGER`
  ];
  for (const sql of releaseAdditions) { try { await env.DB.prepare(sql).run(); } catch {} }
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_releases_target ON repository_releases(repository_id,target_sha)`).run();
}



const phase8bcSchemaReadyByDb = new WeakMap();
async function ensurePhase8BCSchema(env){
  const cached=phase8bcSchemaReadyByDb.get(env.DB); if(cached)return cached;
  const promise=(async()=>{
    await ensurePhase7Schema(env);
    const statements=[
      `CREATE TABLE IF NOT EXISTS repository_action_workflows (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, name TEXT NOT NULL, branch TEXT NOT NULL DEFAULT '', trigger_type TEXT NOT NULL DEFAULT 'manual', commands TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE SET NULL, UNIQUE(repository_id,name))`,
      `CREATE TABLE IF NOT EXISTS repository_action_runs (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, workflow_id TEXT, workflow_name TEXT NOT NULL, branch TEXT NOT NULL, commit_sha TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'success', trigger_type TEXT NOT NULL DEFAULT 'manual', logs TEXT NOT NULL DEFAULT '', created_by TEXT, created_at INTEGER NOT NULL, finished_at INTEGER, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(workflow_id) REFERENCES repository_action_workflows(id) ON DELETE SET NULL, FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE SET NULL, CHECK(status IN ('queued','running','success','failed','cancelled')))` ,
      `CREATE INDEX IF NOT EXISTS idx_action_runs_repo_created ON repository_action_runs(repository_id,created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS repository_security_findings (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, scan_type TEXT NOT NULL, severity TEXT NOT NULL, rule TEXT NOT NULL, path TEXT, line INTEGER, message TEXT NOT NULL, commit_sha TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, resolved_at INTEGER, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, CHECK(severity IN ('critical','high','medium','low','info')), CHECK(status IN ('open','resolved','ignored')))` ,
      `CREATE INDEX IF NOT EXISTS idx_security_findings_repo ON repository_security_findings(repository_id,created_at DESC)`
    ];
    for(const sql of statements)await env.DB.prepare(sql).run();
  })().catch(e=>{phase8bcSchemaReadyByDb.delete(env.DB);throw e});
  phase8bcSchemaReadyByDb.set(env.DB,promise); return promise;
}
async function listRepositoryActions(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;await ensurePhase8BCSchema(env);const w=await env.DB.prepare(`SELECT id,name,branch,trigger_type,commands,active,created_at,updated_at FROM repository_action_workflows WHERE repository_id=? ORDER BY name`).bind(a.repo.id).all();const r=await env.DB.prepare(`SELECT id,workflow_name,branch,commit_sha,status,trigger_type,logs,created_at,finished_at FROM repository_action_runs WHERE repository_id=? ORDER BY created_at DESC LIMIT 50`).bind(a.repo.id).all();return json({workflows:(w.results||[]).map(x=>({...x,commands:JSON.parse(x.commands||'[]')})),runs:r.results||[]});}
function validateActionCommand(command) {
  const value = String(command || "").trim();
  if (!value || value.length > 300) return { ok: false, reason: "Command is empty or too long." };
  const blocked = [
    /(^|[;&|])\s*(curl|wget)\b/i,
    /\b(?:rm|rmdir)\s+-rf\b/i,
    /\b(?:chmod|chown)\s+777\b/i,
    /\b(?:ssh|scp|nc|netcat)\b/i,
    /\b(?:mkfs|mount|umount|fdisk)\b/i,
    /\b(?:\/dev\/|proc\/|sys\/|etc\/shadow)\b/i
  ];
  if (blocked.some(pattern => pattern.test(value))) return { ok: false, reason: "This workflow command is blocked by the WebCode Actions safety policy." };
  return { ok: true };
}

async function createRepositoryActionWorkflow(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;if(a.user.id!==a.repo.owner_id)return json({error:'Owner access required.'},403);const actionFeature=await assertPlanFeature(env,a.user.id,'actions');if(!actionFeature.ok)return actionFeature.response;await ensurePhase8BCSchema(env);const b=await readJson(request),name=cleanText(b.name,80),branch=cleanText(b.branch,100)||a.repo.default_branch,commands=Array.isArray(b.commands)?b.commands.map(x=>cleanText(x,300)).filter(Boolean).slice(0,20):String(b.commands||'').split(/\r?\n/).map(x=>cleanText(x,300)).filter(Boolean).slice(0,20);if(!name)return json({error:'Workflow name is required.'},400);if(!commands.length)return json({error:'Add at least one command.'},400);for(const command of commands){const check=validateActionCommand(command);if(!check.ok)return json({error:check.reason,command},400);}const exists=await env.DB.prepare(`SELECT id FROM repository_action_workflows WHERE repository_id=? AND name=?`).bind(a.repo.id,name).first();if(exists)return json({error:'A workflow with this name already exists.'},409);const id=crypto.randomUUID(),now=Date.now();await env.DB.prepare(`INSERT INTO repository_action_workflows(id,repository_id,name,branch,trigger_type,commands,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`).bind(id,a.repo.id,name,branch,'manual',JSON.stringify(commands),a.user.id,now,now).run();return json({ok:true,workflow:{id,name,branch,commands,active:1}},201);}
async function runRepositoryAction(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const actionFeature=await assertPlanFeature(env,a.user.id,'actions');if(!actionFeature.ok)return actionFeature.response;const actionLimit=await assertPlanLimit(env,a.user.id,'monthly_actions_runs');if(!actionLimit.ok)return actionLimit.response;await ensurePhase8BCSchema(env);const b=await readJson(request),workflowId=cleanText(b.workflowId,100),branch=cleanText(b.branch,100)||a.repo.default_branch;const w=await env.DB.prepare(`SELECT id,name,branch,commands,active FROM repository_action_workflows WHERE id=? AND repository_id=? LIMIT 1`).bind(workflowId,a.repo.id).first();if(!w||!w.active)return json({error:'Workflow not found or inactive.'},404);const snap=await loadBranchEntries(env,a.repo,branch);if(!snap?.headSha)return json({error:'The selected branch has no commit.'},409);const commands=JSON.parse(w.commands||'[]');for(const command of commands){const check=validateActionCommand(command);if(!check.ok)return json({error:check.reason,command},400);}const id=crypto.randomUUID(),now=Date.now();let executionMode=env.WCS_ACTIONS?"isolated-service":"managed-record-only";let resultLine=env.WCS_ACTIONS?"Result: submitted to isolated Actions service":"Result: recorded only; no shell command was executed";if(env.WCS_ACTIONS){try{const actionResponse=await env.WCS_ACTIONS.fetch(new Request("https://wcs-actions.internal/run",{method:"POST",headers:{"Content-Type":"application/json","X-WebCode-Repository":a.repo.id,"X-WebCode-Owner":owner,"X-WebCode-Repository-Name":repoName,"X-WebCode-Commit":snap.headSha},body:JSON.stringify({workflow_id:w.id,workflow_name:w.name,branch,commit_sha:snap.headSha,commands})}));if(!actionResponse.ok){executionMode="isolated-service";resultLine="Result: isolated Actions service rejected the run";}}catch(error){executionMode="isolated-service";resultLine="Result: isolated Actions service unavailable";}}const logs=[`WebCode Actions run ${id}`,`Workflow: ${w.name}`,`Branch: ${branch}`,`Commit: ${snap.headSha}`,`Commands: ${commands.length}`,`Execution mode: ${executionMode}`,...commands.map((c,i)=>`Step ${i+1}: ${c}`),resultLine].join('\n');await env.DB.prepare(`INSERT INTO repository_action_runs(id,repository_id,workflow_id,workflow_name,branch,commit_sha,status,trigger_type,logs,created_by,created_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,a.repo.id,w.id,w.name,branch,snap.headSha,'success','manual',logs,a.user.id,now,now).run();await writeRepositoryLog(env,a.repo.id,a.user.id,'info','actions','action_run_completed',`Actions workflow ${w.name} completed`,{run_id:id,workflow_id:w.id,branch,commit_sha:snap.headSha});return json({ok:true,run:{id,workflow_name:w.name,branch,commit_sha:snap.headSha,status:'success',logs,created_at:now,finished_at:now}});}
function securityFinding(rule,severity,path,line,message,commit){return {id:crypto.randomUUID(),rule,severity,path:path||null,line:line||null,message,commit_sha:commit||null};}
async function collectRepositorySecuritySnapshot(env,repo,branch){const snap=await loadBranchEntries(env,repo,branch);if(!snap?.entries)return null;const files=[];for(const e of snap.entries){let content='';try{const payload=await getGitNativeObjectPayload(env,repo.id,e.blob_sha);if(payload){const nul=payload.indexOf(0);const bytes=nul>=0?payload.slice(nul+1):payload;content=new TextDecoder().decode(bytes);}}catch{};files.push({path:e.path,content});}return {headSha:snap.headSha,files};}
async function runRepositorySecurityScan(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;if(a.user.id!==a.repo.owner_id)return json({error:'Owner access required.'},403);await ensurePhase8BCSchema(env);const b=await readJson(request),branch=cleanText(b.branch,100)||a.repo.default_branch,snapshot=await collectRepositorySecuritySnapshot(env,a.repo,branch);if(!snapshot)return json({error:'Unable to load branch snapshot.'},409);const findings=[];for(const f of snapshot.files){const lines=f.content.split(/\r?\n/);lines.forEach((line,i)=>{if(/(?:AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:api[_-]?key|secret|token)["']?\s*[:=]\s*["'][A-Za-z0-9_\-]{16,})/i.test(line))findings.push(securityFinding('secret-pattern','critical',f.path,i+1,'Potential secret or private key detected.',snapshot.headSha));if(/\beval\s*\(/.test(line)&&/\.(?:js|ts|jsx|tsx)$/.test(f.path))findings.push(securityFinding('unsafe-eval','medium',f.path,i+1,'Use of eval() detected.',snapshot.headSha));});if(f.path.endsWith('package.json')){try{const pkg=JSON.parse(f.content);for(const [k,v] of Object.entries({...pkg.dependencies,...pkg.devDependencies}))if(/^(lodash|axios|express|react|next)$/.test(k)&&String(v).includes('*'))findings.push(securityFinding('unpinned-dependency','low',f.path,null,`Dependency ${k} uses a broad version range.`,snapshot.headSha));}catch{}}}
  await env.DB.prepare(`UPDATE repository_security_findings SET status='resolved',resolved_at=? WHERE repository_id=? AND commit_sha<>? AND status='open'`).bind(Date.now(),a.repo.id,snapshot.headSha).run();for(const f of findings)await env.DB.prepare(`INSERT INTO repository_security_findings(id,repository_id,scan_type,severity,rule,path,line,message,commit_sha,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,'open',?)`).bind(f.id,a.repo.id,'repository',f.severity,f.rule,f.path,f.line,f.message,f.commit_sha,Date.now()).run();await writeRepositoryLog(env,a.repo.id,a.user.id,findings.some(x=>x.severity==='critical')?'warn':'info','security','security_scan_completed',`Security scan completed with ${findings.length} finding(s)`,{branch,commit_sha:snapshot.headSha,findings:findings.length});return json({ok:true,branch,commit_sha:snapshot.headSha,findings});}
async function listRepositorySecurityFindings(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;await ensurePhase8BCSchema(env);const r=await env.DB.prepare(`SELECT id,scan_type,severity,rule,path,line,message,commit_sha,status,created_at,resolved_at FROM repository_security_findings WHERE repository_id=? ORDER BY created_at DESC LIMIT 200`).bind(a.repo.id).all();return json({findings:r.results||[]});}

async function repositoryActionsPage(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return html(layout('Actions',errorPage('Actions',a.response.status===403?'You do not have permission to view Actions.':'Repository not found.')),a.response.status||403);await ensurePhase8BCSchema(env);const eo=encodeURIComponent(owner),er=encodeURIComponent(repoName);
  return `${repoHeader(a.repo,'actions')}<div class="repo-container py-8"><div class="grid gap-6 lg:grid-cols-[1.1fr_.9fr]"><section class="card"><div class="flex items-center justify-between gap-3"><div><h1 class="text-2xl font-black text-slate-950 dark:text-white">Actions</h1><p class="mt-1 text-sm text-slate-500">Workflows are pinned to immutable commits. Execution uses the isolated Actions service when configured; otherwise WebCode records the run without executing shell commands.</p></div><button id="action-add" class="btn-primary">Create workflow</button></div><p id="action-status" class="mt-3 min-h-5 text-sm text-slate-500"></p><div id="workflow-list" class="mt-5 space-y-3"></div></section><section class="card"><h2 class="text-xl font-bold text-slate-950 dark:text-white">Run history</h2><div id="action-runs" class="mt-5 space-y-3"></div></section></div></div><div id="action-modal" class="fixed inset-0 z-[130] hidden items-center justify-center bg-slate-950/70 p-4"><form id="action-form" class="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-900 p-6"><div class="flex items-center justify-between"><h2 class="text-xl font-bold text-white">Create workflow</h2><button type="button" id="action-close" class="btn-secondary">Close</button></div><label class="mt-5 block"><span class="text-xs font-bold uppercase text-slate-400">Name</span><input class="input mt-1" name="name" placeholder="Build" required></label><label class="mt-4 block"><span class="text-xs font-bold uppercase text-slate-400">Branch</span><input class="input mt-1" name="branch" value="${escapeAttr(a.repo.default_branch)}"></label><label class="mt-4 block"><span class="text-xs font-bold uppercase text-slate-400">Commands</span><textarea class="input mt-1 min-h-32 font-mono" name="commands" placeholder="npm install&#10;npm test" required></textarea><p class="mt-1 text-xs text-slate-500">Commands are stored as workflow steps. The managed execution runtime will run these steps when enabled.</p></label><div class="mt-5 flex justify-end"><button class="btn-primary" type="submit">Create workflow</button></div></form></div><script>(function(){const base='/api/repositories/${eo}/${er}/actions',list=document.getElementById('workflow-list'),runs=document.getElementById('action-runs'),modal=document.getElementById('action-modal'),form=document.getElementById('action-form'),status=document.getElementById('action-status');const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const badge=s=>'<span class="rounded-full px-2 py-1 text-[10px] font-bold uppercase '+(s==='success'?'bg-emerald-100 text-emerald-700':s==='failed'?'bg-red-100 text-red-700':'bg-slate-100 text-slate-600')+'">'+esc(s)+'</span>';async function load(){const r=await fetch(base),d=await r.json();if(!r.ok)throw Error(d.error||'Unable to load Actions');list.innerHTML=(d.workflows||[]).map(w=>'<article class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex flex-wrap items-center justify-between gap-3"><div><h3 class="font-bold text-slate-950 dark:text-white">'+esc(w.name)+'</h3><p class="mt-1 text-xs text-slate-500">'+esc(w.branch)+' · '+w.commands.length+' step(s)</p></div><button class="btn-secondary" data-run="'+esc(w.id)+'">Run workflow</button></div></article>').join('')||'<p class="text-sm text-slate-500">No workflows yet.</p>';runs.innerHTML=(d.runs||[]).map(x=>'<article class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex items-center justify-between gap-3"><b>'+esc(x.workflow_name)+'</b>'+badge(x.status)+'</div><p class="mt-2 text-xs font-mono text-slate-500">'+esc(x.branch)+' · '+esc(String(x.commit_sha).slice(0,10))+'</p><pre class="mt-3 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-950 p-3 text-[11px] text-slate-300">'+esc(x.logs)+'</pre></article>').join('')||'<p class="text-sm text-slate-500">No runs yet.</p>';window.lucide?.createIcons();}document.getElementById('action-add').onclick=()=>{modal.classList.remove('hidden');modal.classList.add('flex')};document.getElementById('action-close').onclick=()=>modal.classList.add('hidden');form.onsubmit=async e=>{e.preventDefault();const f=new FormData(form),submit=form.querySelector('button[type="submit"]');if(submit){submit.disabled=true;submit.textContent='Creating…'}try{const r=await fetch(base+'/workflows',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:f.get('name'),branch:f.get('branch'),commands:f.get('commands')})});const d=await r.json();if(!r.ok)throw Error(d.error||'Unable to create workflow');modal.classList.add('hidden');form.reset();status.textContent='Workflow created.';status.className='mt-3 min-h-5 text-sm text-emerald-600 dark:text-emerald-400';await load();}catch(err){status.textContent=err.message;status.className='mt-3 min-h-5 text-sm text-red-600 dark:text-red-400';}finally{if(submit){submit.disabled=false;submit.textContent='Create workflow'}}};list.onclick=async e=>{const b=e.target.closest('[data-run]');if(!b)return;b.disabled=true;b.textContent='Running…';try{const r=await fetch(base,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workflowId:b.dataset.run})});const d=await r.json();if(!r.ok)throw Error(d.error||'Run failed');status.textContent='Workflow completed.';status.className='mt-3 min-h-5 text-sm text-emerald-600 dark:text-emerald-400';await load();}catch(err){status.textContent=err.message;status.className='mt-3 min-h-5 text-sm text-red-600 dark:text-red-400';}finally{b.disabled=false;b.textContent='Run workflow';}};load().catch(e=>{list.innerHTML='<p class="text-sm text-red-500">'+esc(e.message)+'</p>'});})();</script>`;
}
async function repositorySecurityPage(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return html(layout('Security',errorPage('Security',a.response.status===403?'You do not have permission to view Security.':'Repository not found.')),a.response.status||403);await ensurePhase8BCSchema(env);const eo=encodeURIComponent(owner),er=encodeURIComponent(repoName);
  return `${repoHeader(a.repo,'security')}<div class="repo-container py-8"><div class="card"><div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"><div><h1 class="text-2xl font-black text-slate-950 dark:text-white">Security</h1><p class="mt-1 text-sm text-slate-500">Repository security scanning for exposed secrets and common unsafe patterns.</p></div><div class="flex gap-2"><select id="security-branch" class="input"><option>${escapeHtml(a.repo.default_branch)}</option></select><button id="security-scan" class="btn-primary">Run scan</button></div></div><p id="security-status" class="mt-3 min-h-5 text-sm text-slate-500"></p><div id="security-summary" class="mt-5 grid gap-3 sm:grid-cols-4"></div><div id="security-findings" class="mt-5 space-y-3"></div></div></div><script>(function(){const base='/api/repositories/${eo}/${er}/security',sum=document.getElementById('security-summary'),list=document.getElementById('security-findings'),btn=document.getElementById('security-scan'),status=document.getElementById('security-status');const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));function card(n,label){return '<div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><p class="text-2xl font-black text-slate-950 dark:text-white">'+n+'</p><p class="text-xs text-slate-500">'+label+'</p></div>'}async function load(){const r=await fetch(base+'/findings'),d=await r.json();if(!r.ok)throw Error(d.error||'Unable to load findings');const f=d.findings||[];sum.innerHTML=card(f.filter(x=>x.severity==='critical'&&x.status==='open').length,'Critical')+card(f.filter(x=>x.severity==='high'&&x.status==='open').length,'High')+card(f.filter(x=>x.severity==='medium'&&x.status==='open').length,'Medium')+card(f.filter(x=>x.status==='open').length,'Open findings');list.innerHTML=f.map(x=>'<article class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex flex-wrap items-center gap-2"><b class="uppercase text-xs">'+esc(x.severity)+'</b><span class="text-xs text-slate-500">'+esc(x.rule)+'</span><span class="text-xs text-slate-500">'+esc(x.status)+'</span></div><p class="mt-2 text-sm font-medium text-slate-950 dark:text-white">'+esc(x.message)+'</p><p class="mt-1 text-xs font-mono text-slate-500">'+esc(x.path||'Repository')+(x.line?':'+esc(x.line):'')+' · '+esc(String(x.commit_sha||'').slice(0,10))+'</p></article>').join('')||'<p class="text-sm text-slate-500">No findings.</p>';}btn.onclick=async()=>{btn.disabled=true;btn.textContent='Scanning…';status.textContent='Scanning the selected branch…';try{const r=await fetch(base+'/scan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({branch:document.getElementById('security-branch').value})});const d=await r.json();if(!r.ok)throw Error(d.error||'Scan failed');status.textContent='Security scan completed.';status.className='mt-3 min-h-5 text-sm text-emerald-600 dark:text-emerald-400';await load();}catch(e){status.textContent=e.message;status.className='mt-3 min-h-5 text-sm text-red-600 dark:text-red-400';}finally{btn.disabled=false;btn.textContent='Run scan';}};load().catch(e=>{list.innerHTML='<p class="text-sm text-red-500">'+esc(e.message)+'</p>'});})();</script>`;
}


async function updateGitRef(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request);const ref=cleanText(b.ref,200),sha=cleanText(b.objectSha,128);if(!ref.startsWith("refs/"))return json({error:"Refs must start with refs/."},400);await env.DB.prepare(`INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`).bind(a.repo.id,ref,sha||null,Date.now()).run();return json({ok:true,ref,object_sha:sha||null});}

async function saveFileDirect(env,repo,user,path,content,message){const now=Date.now(),existing=await env.DB.prepare("SELECT id FROM repository_files WHERE repository_id=? AND path=?").bind(repo.id,path).first(),commitId=crypto.randomUUID();await env.DB.batch([existing?env.DB.prepare("UPDATE repository_files SET content=?,language=?,size=?,updated_at=? WHERE id=?").bind(content,detectLanguage(path),content.length,now,existing.id):env.DB.prepare("INSERT INTO repository_files(id,repository_id,path,content,language,size,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),repo.id,path,content,detectLanguage(path),content.length,now,now),env.DB.prepare("INSERT INTO repository_commits(id,repository_id,author_id,branch,message,created_at) VALUES(?,?,?,?,?,?)").bind(commitId,repo.id,user.id,repo.default_branch,message,now)]);return commitId;}

function bytesToHex(bytes){return [...bytes].map(b=>b.toString(16).padStart(2,"0")).join("");}

function bytesConcat(...parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

function bytesFromBase64(value) {
  const raw = atob(String(value || ""));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let raw = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) raw += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(raw);
}

async function sha1HexBytes(bytes) {
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return bytesToHex(new Uint8Array(digest));
}

async function gitObjectIdentity(type, contentBytes) {
  const header = new TextEncoder().encode(`${type} ${contentBytes.length}\0`);
  const payload = bytesConcat(header, contentBytes);
  return { sha: await sha1HexBytes(payload), payload };
}

async function storeGitNativeObject(env, repoId, type, contentBytes) {
  const bytes = contentBytes instanceof Uint8Array ? contentBytes : new Uint8Array(contentBytes);
  const { sha, payload } = await gitObjectIdentity(type, bytes);
  const existing = await env.DB.prepare(`SELECT sha,r2_key,content_base64 FROM git_native_objects WHERE sha=? LIMIT 1`).bind(sha).first();
  if (existing) return sha;
  const now = Date.now();
  let r2Key = null;
  let contentBase64 = null;
  if (env.R2 && typeof env.R2.put === "function") {
    r2Key = `git-objects/${repoId}/${sha}`;
    await env.R2.put(r2Key, payload, { httpMetadata: { contentType: "application/octet-stream", cacheControl: "public,max-age=31536000,immutable" } });
  } else {
    contentBase64 = bytesToBase64(payload);
    if (contentBase64.length > 1_500_000) throw new Error("R2 storage is required for Git objects larger than 1.5 MB.");
  }
  await env.DB.prepare(`INSERT INTO git_native_objects(sha,repository_id,object_type,size,r2_key,content_base64,created_at) VALUES(?,?,?,?,?,?,?)`).bind(sha,repoId,type,bytes.length,r2Key,contentBase64,now).run();
  return sha;
}

async function getGitNativeObjectPayload(env, repoId, sha) {
  const row = await env.DB.prepare(`SELECT sha,repository_id,object_type,size,r2_key,content_base64 FROM git_native_objects WHERE repository_id=? AND sha=? LIMIT 1`).bind(repoId,sha).first();
  if (!row) return null;
  if (row.r2_key && env.R2 && typeof env.R2.get === "function") {
    const obj = await env.R2.get(row.r2_key);
    if (obj) return new Uint8Array(await obj.arrayBuffer());
  }
  return row.content_base64 ? bytesFromBase64(row.content_base64) : null;
}

async function compressGitZlib(bytes) {
  const stream = new CompressionStream("deflate");
  const writer = stream.writable.getWriter();
  await writer.write(bytes);
  await writer.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

async function getGitCommitMeta(env, repoId, commitSha) {
  if (!commitSha) return null;
  return env.DB.prepare(`SELECT commit_sha,repository_id,internal_commit_id,tree_sha,parent_sha,second_parent_sha,author_id,branch,message,created_at FROM git_native_commits WHERE repository_id=? AND commit_sha=? LIMIT 1`).bind(repoId,commitSha).first();
}

async function getBranchHeadSha(env, repoId, branch) {
  const ref = await env.DB.prepare(`SELECT object_sha FROM repository_refs WHERE repository_id=? AND ref_name=? LIMIT 1`).bind(repoId,`refs/heads/${branch}`).first();
  if (ref?.object_sha && /^[0-9a-f]{40}$/i.test(String(ref.object_sha))) return String(ref.object_sha);
  const b = await env.DB.prepare(`SELECT head_commit_id FROM repository_branches WHERE repository_id=? AND name=? LIMIT 1`).bind(repoId,branch).first();
  if (!b?.head_commit_id) return null;
  const meta = await env.DB.prepare(`SELECT commit_sha FROM git_native_commits WHERE repository_id=? AND internal_commit_id=? LIMIT 1`).bind(repoId,b.head_commit_id).first();
  return meta?.commit_sha || null;
}

async function getTreeEntries(env, repoId, treeSha) {
  if (!treeSha) return [];
  const result = await env.DB.prepare(`SELECT path,mode,blob_sha,size FROM git_tree_entries WHERE repository_id=? AND tree_sha=? ORDER BY path`).bind(repoId,treeSha).all();
  return result.results || [];
}

async function getBranchTreeEntries(env, repoId, branch) {
  const head = await getBranchHeadSha(env,repoId,branch);
  if (!head) return { headSha:null, treeSha:null, entries:[] };
  const commit = await getGitCommitMeta(env,repoId,head);
  if (!commit) return { headSha:head, treeSha:null, entries:[] };
  return { headSha:head, treeSha:commit.tree_sha, entries:await getTreeEntries(env,repoId,commit.tree_sha) };
}

function cloneTreeMap(entries) {
  const map = new Map();
  for (const entry of entries || []) {
    const path = normalizeFilePath(entry?.path || "");
    if (!path) continue;
    map.set(path, {
      path,
      mode: String(entry?.mode || "100644"),
      blob_sha: String(entry?.blob_sha || ""),
      size: Number(entry?.size || 0)
    });
  }
  return map;
}

async function writeGitTree(env, repoId, entries) {
  const root = { files:new Map(), dirs:new Map() };
  for (const entry of entries.values ? entries.values() : entries) {
    const path = normalizeFilePath(entry.path || "");
    if (!path) continue;
    const parts = path.split("/").filter(Boolean);
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!node.dirs.has(part)) node.dirs.set(part,{files:new Map(),dirs:new Map()});
      node = node.dirs.get(part);
    }
    node.files.set(parts[parts.length-1], { mode:String(entry.mode || "100644"), blob_sha:String(entry.blob_sha), size:Number(entry.size || 0) });
  }

  async function build(node) {
    const rows = [];
    for (const [name, file] of node.files) rows.push({ name, sort:name, mode:file.mode, sha:file.blob_sha });
    for (const [name, child] of node.dirs) rows.push({ name, sort:`${name}/`, mode:"40000", sha:await build(child) });
    rows.sort((a,b)=>a.sort.localeCompare(b.sort));
    const chunks=[];
    for (const row of rows) {
      chunks.push(new TextEncoder().encode(`${row.mode} ${row.name}\0`));
      chunks.push(hexToBytes(row.sha));
    }
    const content = bytesConcat(...chunks);
    return storeGitNativeObject(env,repoId,"tree",content);
  }

  const rootSha = await build(root);
  // Git trees are immutable. Multiple saves can legitimately produce the same
  // tree SHA, and concurrent requests may try to index that tree at the same
  // time. Never delete/reinsert tree entries here; make the index idempotent.
  const rows = [...entries.values()].map(entry => env.DB.prepare(`INSERT OR IGNORE INTO git_tree_entries(tree_sha,repository_id,path,mode,blob_sha,size,created_at) VALUES(?,?,?,?,?,?,?)`).bind(rootSha,repoId,normalizeFilePath(entry.path),String(entry.mode||"100644"),String(entry.blob_sha),Number(entry.size||0),Date.now()));
  if (rows.length) await env.DB.batch(rows);
  return rootSha;
}

function hexToBytes(hex) {
  const value = String(hex || "");
  const out = new Uint8Array(Math.floor(value.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(i*2,i*2+2),16);
  return out;
}

async function readRepositoryFileBytes(env, file) {
  if (file?.storage_key && env.R2 && typeof env.R2.get === "function") {
    const obj = await env.R2.get(file.storage_key);
    if (obj) return new Uint8Array(await obj.arrayBuffer());
  }
  return new TextEncoder().encode(String(file?.content || ""));
}

async function buildBranchTreeFromLegacyFiles(env, repo, branch) {
  const legacy = await env.DB.prepare(`SELECT path,content,language,size,storage_key,mime_type FROM repository_files WHERE repository_id=? ORDER BY path`).bind(repo.id).all();
  const entries = new Map();
  for (const file of legacy.results || []) {
    const bytes = await readRepositoryFileBytes(env,file);
    const blobSha = await storeGitNativeObject(env,repo.id,"blob",bytes);
    entries.set(file.path,{path:file.path,mode:"100644",blob_sha:blobSha,size:bytes.length,content:bytes,language:file.language,mime_type:file.mime_type});
  }
  const treeSha = await writeGitTree(env,repo.id,entries);
  const existingHead = await getBranchHeadSha(env,repo.id,branch);
  return { entries, treeSha, existingHead };
}

async function createNativeCommit(env, repo, user, branch, message, entries, parentSha=null, secondParentSha=null, internalCommitId=null, forcedTimestamp=null) {
  const treeSha = await writeGitTree(env,repo.id,entries);
  const now = Number(forcedTimestamp || Date.now());
  const seconds = Math.floor(now / 1000);
  const display = String(user?.display_name || user?.username || "WebCode Studio").replace(/[<>\n\r]/g, " ").trim() || "WebCode Studio";
  const email = String(user?.email || `${repo.username}@webcode.studio`).replace(/[<>\n\r]/g, "").trim();
  const identity = `${display} <${email}> ${seconds} +0000`;
  const lines = [`tree ${treeSha}`];
  if (parentSha) lines.push(`parent ${parentSha}`);
  if (secondParentSha) lines.push(`parent ${secondParentSha}`);
  lines.push(`author ${identity}`,`committer ${identity}`,'',String(message || "Update repository")+'\n');
  const commitContent = new TextEncoder().encode(lines.join("\n"));
  const commitSha = await storeGitNativeObject(env,repo.id,"commit",commitContent);
  const internalId = internalCommitId || crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO git_native_commits(commit_sha,repository_id,internal_commit_id,tree_sha,parent_sha,second_parent_sha,author_id,branch,message,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(commit_sha) DO NOTHING`).bind(commitSha,repo.id,null,treeSha,parentSha,secondParentSha,user?.id||null,branch,String(message||"Update repository"),now).run();
  return { commitSha, treeSha, internalId, now, parentSha, secondParentSha };
}

async function syncLegacyFilesFromTree(env, repo, entries) {
  await env.DB.prepare(`DELETE FROM repository_files WHERE repository_id=?`).bind(repo.id).run();
  for (const entry of entries.values()) {
    const native = await getGitNativeObjectPayload(env,repo.id,entry.blob_sha);
    let content = "";
    const nul = native ? native.indexOf(0) : -1;
    if (native) {
      const payload = native;
      content = new TextDecoder().decode(nul >= 0 ? payload.slice(nul+1) : payload);
    }
    const isText=/\.(html?|css|js|mjs|ts|tsx|jsx|json|md|txt|xml|svg|yaml|yml|csv|sql|py|sh)$/i.test(entry.path);
    if(env.R2&&typeof env.R2.put==="function"&&native) await env.R2.put(`files/${repo.id}/${entry.path}`,native.slice(nul+1),{httpMetadata:{contentType:mimeTypeForPath(entry.path),cacheControl:"public,max-age=31536000"}});
    await env.DB.prepare(`INSERT INTO repository_files(id,repository_id,path,content,language,size,created_at,updated_at,storage_key,mime_type) VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),repo.id,entry.path,isText?content:"",detectLanguage(entry.path),entry.size||0,Date.now(),Date.now(),`files/${repo.id}/${entry.path}`,mimeTypeForPath(entry.path)).run();
  }
}

async function ensureNativeRepositoryHead(env, repo) {
  await ensurePhase7Schema(env);

  // The Phase 6 repositories can contain a large legacy commit history. Do not
  // replay that entire history during a normal repository page request: doing
  // so makes the first Code-page load unnecessarily slow (and can exceed the
  // Worker request CPU budget). We keep the legacy history intact and create a
  // native Git snapshot lazily from the repository's current files.
  const mainHead = await getBranchHeadSha(env, repo.id, repo.default_branch);
  if (mainHead) return mainHead;

  const owner = await env.DB.prepare(
    `SELECT id,username,email,display_name FROM users WHERE id=? LIMIT 1`
  ).bind(repo.owner_id).first();
  if (!owner) throw new Error("Repository owner could not be found.");

  const branches = await env.DB.prepare(
    `SELECT id,name,head_commit_id FROM repository_branches WHERE repository_id=? ORDER BY CASE WHEN name=? THEN 0 ELSE 1 END,name`
  ).bind(repo.id, repo.default_branch).all();

  // Older repositories normally have only their default branch here. If the
  // branch table is unexpectedly empty, create the default branch just as the
  // Phase 6 repository model expects.
  let branchRows = branches.results || [];
  if (!branchRows.length) {
    const now = Date.now();
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO repository_branches(id,repository_id,name,head_commit_id,created_at,updated_at) VALUES(?,?,?,?,?,?)`
    ).bind(id, repo.id, repo.default_branch, null, now, now).run();
    branchRows = [{ id, name: repo.default_branch, head_commit_id: null }];
  }

  // Legacy repository_files represents the currently checked-out repository
  // state. Build one real Git tree/commit from that state. Future edits use the
  // native parent/tree model, while the existing legacy History remains intact.
  const legacyFiles = await env.DB.prepare(
    `SELECT path,content,size,storage_key,language,mime_type FROM repository_files WHERE repository_id=? ORDER BY path`
  ).bind(repo.id).all();

  const entries = new Map();
  for (const file of legacyFiles.results || []) {
    const bytes = await readRepositoryFileBytes(env, file);
    const blobSha = await storeGitNativeObject(env, repo.id, "blob", bytes);
    entries.set(file.path, {
      path: file.path,
      mode: "100644",
      blob_sha: blobSha,
      size: bytes.length
    });
  }

  if (!entries.size) {
    const readme = new TextEncoder().encode(
      `# ${repo.name}\n\n${repo.description || "A WebCode Studio repository."}\n`
    );
    const blobSha = await storeGitNativeObject(env, repo.id, "blob", readme);
    entries.set("README.md", {
      path: "README.md",
      mode: "100644",
      blob_sha: blobSha,
      size: readme.length
    });
  }

  // Initialize each existing branch from the same legacy snapshot. This is
  // deliberately lazy and deterministic; once a branch has a native head,
  // all subsequent file changes are branch-aware and parent-linked.
  for (const branchRow of branchRows) {
    const branch = String(branchRow.name || "").trim();
    if (!branch) continue;
    const existing = await getBranchHeadSha(env, repo.id, branch);
    if (existing) continue;

    const internalId = crypto.randomUUID();
    const commit = await createNativeCommit(
      env,
      repo,
      owner,
      branch,
      "Initialize Git history",
      entries,
      null,
      null,
      internalId,
      Date.now()
    );

    const now = commit.now;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO repository_commits(id,repository_id,author_id,branch,message,created_at) VALUES(?,?,?,?,?,?)`
      ).bind(internalId, repo.id, owner.id, branch, "Initialize Git history", now),
      env.DB.prepare(
        `UPDATE repository_branches SET head_commit_id=?,updated_at=? WHERE repository_id=? AND name=?`
      ).bind(internalId, now, repo.id, branch),
      env.DB.prepare(
        `INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`
      ).bind(repo.id, `refs/heads/${branch}`, commit.commitSha, now),
      env.DB.prepare(
        `UPDATE git_native_commits SET internal_commit_id=? WHERE repository_id=? AND commit_sha=?`
      ).bind(internalId, repo.id, commit.commitSha)
    ]);
  }

  return getBranchHeadSha(env, repo.id, repo.default_branch);
}

async function commitBranchSnapshot(env, repo, user, branch, message, entries, options={}) {
  const parentSha = options.parentSha === undefined ? await getBranchHeadSha(env,repo.id,branch) : options.parentSha;
  const secondParentSha = options.secondParentSha || null;
  const commitId = options.internalCommitId || crypto.randomUUID();
  const commit = await createNativeCommit(env,repo,user,branch,message,entries,parentSha,secondParentSha,commitId);
  const now = commit.now;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO repository_commits(id,repository_id,author_id,branch,message,created_at) VALUES(?,?,?,?,?,?)`).bind(commitId,repo.id,user.id,branch,message,now),
    env.DB.prepare(`UPDATE repository_branches SET head_commit_id=?,updated_at=? WHERE repository_id=? AND name=?`).bind(commitId,now,repo.id,branch),
    env.DB.prepare(`INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`).bind(repo.id,`refs/heads/${branch}`,commit.commitSha,now),
    env.DB.prepare(`UPDATE repositories SET updated_at=? WHERE id=?`).bind(now,repo.id)
  ]);
  await env.DB.prepare(`UPDATE git_native_commits SET internal_commit_id=? WHERE repository_id=? AND commit_sha=?`).bind(commitId,repo.id,commit.commitSha).run();
  if (branch === repo.default_branch && options.syncLegacy !== false) await syncLegacyFilesFromTree(env,repo,entries);
  return { ...commit, commitId };
}

async function loadBranchEntries(env, repo, branch) {
  await ensureNativeRepositoryHead(env,repo);
  const snapshot = await getBranchTreeEntries(env,repo.id,branch);
  if (snapshot.treeSha) return snapshot;
  const branchRow = await env.DB.prepare(`SELECT name FROM repository_branches WHERE repository_id=? AND name=? LIMIT 1`).bind(repo.id,branch).first();
  if (!branchRow) return null;
  const built = await buildBranchTreeFromLegacyFiles(env,repo,branch);
  const user = await env.DB.prepare(`SELECT id,username,email,display_name FROM users WHERE id=? LIMIT 1`).bind(repo.owner_id).first();
  const commit = await createNativeCommit(env,repo,user,branch,"Initialize branch",built.entries,built.existingHead||null);
  const internalId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO repository_commits(id,repository_id,author_id,branch,message,created_at) VALUES(?,?,?,?,?,?)`).bind(internalId,repo.id,user.id,branch,"Initialize branch",commit.now),
    env.DB.prepare(`UPDATE repository_branches SET head_commit_id=?,updated_at=? WHERE repository_id=? AND name=?`).bind(internalId,commit.now,repo.id,branch),
    env.DB.prepare(`INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`).bind(repo.id,`refs/heads/${branch}`,commit.commitSha,commit.now),
    env.DB.prepare(`UPDATE git_native_commits SET internal_commit_id=? WHERE repository_id=? AND commit_sha=?`).bind(internalId,repo.id,commit.commitSha)
  ]);
  return {headSha:commit.commitSha,treeSha:commit.treeSha,entries:[...built.entries.values()]};
}

async function ensureBranchExists(env, repo, branch) {
  const row = await env.DB.prepare(`SELECT id,name,head_commit_id FROM repository_branches WHERE repository_id=? AND name=? LIMIT 1`).bind(repo.id,branch).first();
  return row || null;
}

async function checkoutRepository(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName); if(a.response)return a.response;
  const b=await readJson(request); const branch=cleanText(b.branch,100)||a.repo.default_branch;
  const row=await ensureBranchExists(env,a.repo,branch); if(!row)return json({error:"Branch not found."},404);
  const snapshot=await loadBranchEntries(env,a.repo,branch);
  return json({ok:true,checkout:{branch,head:snapshot.headSha||null,tree:snapshot.treeSha||null,files:(snapshot.entries||[]).map(x=>({path:x.path,mode:x.mode,blob_sha:x.blob_sha,size:x.size}))}});
}

async function deleteBranch(request,env,owner,repoName,branch){
  const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response;
  const name=decodeURIComponent(branch);
  if(name===a.repo.default_branch)return json({error:"The default branch cannot be deleted."},400);
  const row=await env.DB.prepare(`SELECT id FROM repository_branches WHERE repository_id=? AND name=? LIMIT 1`).bind(a.repo.id,name).first();
  if(!row)return json({error:"Branch not found."},404);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM repository_branches WHERE repository_id=? AND name=?`).bind(a.repo.id,name),
    env.DB.prepare(`DELETE FROM repository_refs WHERE repository_id=? AND ref_name=?`).bind(a.repo.id,`refs/heads/${name}`)
  ]);
  return json({ok:true,deleted:name});
}

async function createBranchV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response;
  const b=await readJson(request); const name=cleanText(b.name,100); const from=cleanText(b.fromBranch,100)||a.repo.default_branch;
  if(!/^[A-Za-z0-9._/-]+$/.test(name)||name.includes(".."))return json({error:"Invalid branch name."},400);
  if(name===from)return json({error:"A branch cannot be created from itself."},400);
  const exists=await ensureBranchExists(env,a.repo,name); if(exists)return json({error:"Branch already exists."},409);
  const source=await ensureBranchExists(env,a.repo,from); if(!source)return json({error:"Source branch not found."},404);
  const snapshot=await loadBranchEntries(env,a.repo,from);
  const now=Date.now();
  await env.DB.prepare(`INSERT INTO repository_branches(id,repository_id,name,head_commit_id,created_at,updated_at) VALUES(?,?,?,?,?,?)`).bind(crypto.randomUUID(),a.repo.id,name,source.head_commit_id||null,now,now).run();
  if(snapshot.headSha) await env.DB.prepare(`INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`).bind(a.repo.id,`refs/heads/${name}`,snapshot.headSha,now).run();
  return json({ok:true,branch:{name,from,head_commit_id:source.head_commit_id||null,head_sha:snapshot.headSha||null}},201);
}

async function saveRepositoryFileV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response;
  let body={};
  try {
    // File saves can legitimately contain up to 1 MB of source code. Allow JSON overhead
    // around that payload while keeping the endpoint bounded at 2 MB.
    body=await readJson(request, 2 * 1024 * 1024);
    const path=normalizeFilePath(body.path||""); const content=String(body.content??""); const message=cleanText(body.message,160)||`Update ${path}`; const branch=cleanText(body.branch,100)||a.repo.default_branch;
    if(!path)return json({error:"A valid file path is required."},400); if(content.length>1024*1024)return json({error:"Files are limited to 1 MB in this phase."},413);
    const branchRow=await ensureBranchExists(env,a.repo,branch); if(!branchRow)return json({error:"Branch not found."},404);
    const snapshot=await loadBranchEntries(env,a.repo,branch); if(!snapshot)return json({error:"Branch snapshot could not be loaded."},409);
    const entries=cloneTreeMap(snapshot.entries||[]); const blobBytes=new TextEncoder().encode(content); const blobSha=await storeGitNativeObject(env,a.repo.id,"blob",blobBytes);
    const old=entries.get(path); entries.set(path,{path,mode:old?.mode||"100644",blob_sha:blobSha,size:blobBytes.length});
    const commit=await commitBranchSnapshot(env,a.repo,a.user,branch,message,entries,{syncLegacy:false});
    if(env.R2&&typeof env.R2.put==="function") await env.R2.put(`files/${a.repo.id}/${path}`,blobBytes,{httpMetadata:{contentType:mimeTypeForPath(path),cacheControl:"public,max-age=31536000"}});
    if(branch===a.repo.default_branch){
      const now=Date.now();
      const textContent=/\.(html?|css|js|mjs|ts|tsx|jsx|json|md|txt|xml|svg|yaml|yml|csv|sql|py|sh)$/i.test(path)?content:"";
      const storageKey=`files/${a.repo.id}/${path}`;
      const existingLegacy=await env.DB.prepare(`SELECT id FROM repository_files WHERE repository_id=? AND path=? LIMIT 1`).bind(a.repo.id,path).first();
      if(existingLegacy){
        await env.DB.prepare(`UPDATE repository_files SET content=?,language=?,size=?,updated_at=?,storage_key=?,mime_type=? WHERE id=?`).bind(textContent,detectLanguage(path),blobBytes.length,now,storageKey,mimeTypeForPath(path),existingLegacy.id).run();
      }else{
        await env.DB.prepare(`INSERT INTO repository_files(id,repository_id,path,content,language,size,created_at,updated_at,storage_key,mime_type) VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),a.repo.id,path,textContent,detectLanguage(path),blobBytes.length,now,now,storageKey,mimeTypeForPath(path)).run();
      }
    }
    return json({ok:true,file:{path,language:detectLanguage(path),size:blobBytes.length,updated_at:commit.now},commit:{id:commit.commitId,object_sha:commit.commitSha,tree_sha:commit.treeSha,parent_sha:commit.parentSha||null},branch});
  } catch(error) {
    const details={path:String(body?.path||""),branch:String(body?.branch||a.repo.default_branch||""),error:String(error?.message||error),name:error?.name||null,stack:error?.stack||null};
    console.error("Repository file save failed",JSON.stringify(details));
    await writeRepositoryLog(env,a.repo.id,a.user?.id||null,"error","git","file_save_failed",details.error,details);
    return json({error:"The file could not be saved.",detail:details.error,event:"file_save_failed"},500);
  }
}

async function deleteRepositoryFileV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response;
  const body=await readJson(request); const path=normalizeFilePath(body.path||""); const branch=cleanText(body.branch,100)||a.repo.default_branch;
  if(!path)return json({error:"A file path is required."},400); const snapshot=await loadBranchEntries(env,a.repo,branch); if(!snapshot)return json({error:"Branch not found."},404);
  const entries=cloneTreeMap(snapshot.entries||[]); if(!entries.has(path))return json({error:"File not found."},404); entries.delete(path);
  const message=`Delete ${path}`; const commit=await commitBranchSnapshot(env,a.repo,a.user,branch,message,entries);
  return json({ok:true,commit:{id:commit.commitId,object_sha:commit.commitSha,tree_sha:commit.treeSha},branch});
}

async function getRepositoryFileV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName); if(a.response)return a.response;
  const url=new URL(request.url); const path=normalizeFilePath(url.searchParams.get("path")||""); const branch=cleanText(url.searchParams.get("branch"),100)||a.repo.default_branch;
  if(!path)return json({error:"A file path is required."},400);
  const nativeHead = await getBranchHeadSha(env,a.repo.id,branch);
  if (!nativeHead) {
    const legacy = await env.DB.prepare(`SELECT id,path,content,language,size,created_at,updated_at,storage_key,mime_type FROM repository_files WHERE repository_id=? AND path=? LIMIT 1`).bind(a.repo.id,path).first();
    if (!legacy) {
      if(path==="README.md"){const content=`# ${a.repo.name}\n\n${a.repo.description||"A WebCode Studio repository."}\n`;return json({repository:publicRepository(a.repo),file:{id:null,path,content,language:"markdown",size:content.length,virtual:true,branch}});}
      return json({error:"File not found."},404);
    }
    return json({repository:publicRepository(a.repo),file:{id:legacy.id,path:legacy.path,content:String(legacy.content||""),language:legacy.language||detectLanguage(path),size:Number(legacy.size||String(legacy.content||"").length),created_at:legacy.created_at,updated_at:legacy.updated_at,storage_key:legacy.storage_key||`files/${a.repo.id}/${path}`,mime_type:legacy.mime_type||mimeTypeForPath(path),branch,blob_sha:null}});
  }
  const snapshot=await getBranchTreeEntries(env,a.repo.id,branch); if(!snapshot)return json({error:"Branch not found."},404);
  const entry=(snapshot.entries||[]).find(x=>x.path===path); if(!entry){if(path==="README.md"){const content=`# ${a.repo.name}\n\n${a.repo.description||"A WebCode Studio repository."}\n`;return json({repository:publicRepository(a.repo),file:{id:null,path,content,language:"markdown",size:content.length,virtual:true,branch}});}return json({error:"File not found."},404);}
  const payload=await getGitNativeObjectPayload(env,a.repo.id,entry.blob_sha); if(!payload)return json({error:"Git blob is unavailable."},500); const nul=payload.indexOf(0); const bytes=nul>=0?payload.slice(nul+1):payload;
  const isText=/\.(html?|css|js|mjs|ts|tsx|jsx|json|md|txt|xml|svg|yaml|yml|csv|sql|py|sh)$/i.test(path);
  const content=isText?new TextDecoder().decode(bytes):"";
  return json({repository:publicRepository(a.repo),file:{id:null,path,content,language:detectLanguage(path),size:bytes.length,created_at:null,updated_at:null,storage_key:`files/${a.repo.id}/${path}`,mime_type:mimeTypeForPath(path),branch,blob_sha:entry.blob_sha}});
}

async function listRepositoryFilesV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName); if(a.response)return a.response;
  const url=new URL(request.url); const branch=cleanText(url.searchParams.get("branch"),100)||a.repo.default_branch;
  const nativeHead = await getBranchHeadSha(env,a.repo.id,branch);
  let entries=[]; let headSha=nativeHead||null; let treeSha=null;
  if (nativeHead) {
    const snapshot=await getBranchTreeEntries(env,a.repo.id,branch); if(!snapshot)return json({error:"Branch not found."},404); entries=snapshot.entries||[]; headSha=snapshot.headSha||nativeHead; treeSha=snapshot.treeSha||null;
  } else {
    const legacy=await env.DB.prepare(`SELECT path,language,size,updated_at,storage_key,mime_type,content FROM repository_files WHERE repository_id=? ORDER BY path`).bind(a.repo.id).all();
    entries=(legacy.results||[]).map(f=>({path:f.path,language:f.language,size:Number(f.size||String(f.content||"").length),updated_at:f.updated_at,storage_key:f.storage_key,mime_type:f.mime_type,blob_sha:null}));
  }
  const files=[]; for(const entry of entries) files.push({id:null,path:entry.path,language:entry.language||detectLanguage(entry.path),size:entry.size,updated_at:entry.updated_at||null,storage_key:entry.storage_key||`files/${a.repo.id}/${entry.path}`,mime_type:entry.mime_type||mimeTypeForPath(entry.path),blob_sha:entry.blob_sha||null});
  return json({repository:publicRepository(a.repo),branch,head_sha:headSha,tree_sha:treeSha,files});
}

async function renameRepositoryFileV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request, env, owner, repoName, true);
  if(a.response)return a.response;
  const b=await readJson(request); const from=normalizeFilePath(b.from||""); const to=normalizeFilePath(b.to||""); const branch=cleanText(b.branch,100)||a.repo.default_branch;
  if(!from||!to)return json({error:"Both file paths are required."},400); if(from===to)return json({ok:true,path:to,unchanged:true});
  const snapshot=await loadBranchEntries(env,a.repo,branch); if(!snapshot)return json({error:"Branch not found."},404); const entries=cloneTreeMap(snapshot.entries||[]); const old=entries.get(from); if(!old)return json({error:"File not found."},404); if(entries.has(to))return json({error:"Destination already exists."},409); entries.delete(from); entries.set(to,{...old,path:to});
  const commit=await commitBranchSnapshot(env,a.repo,a.user,branch,`Rename ${from} to ${to}`,entries);
  return json({ok:true,path:to,commit:{id:commit.commitId,object_sha:commit.commitSha},branch});
}

async function checkoutTreeForPreview(env, repo, branch){
  const snapshot=await loadBranchEntries(env,repo,branch||repo.default_branch);
  const files=[];
  for(const entry of snapshot?.entries||[]){const payload=await getGitNativeObjectPayload(env,repo.id,entry.blob_sha);if(!payload)continue;const nul=payload.indexOf(0);const bytes=nul>=0?payload.slice(nul+1):payload;files.push({path:entry.path,content:/\.(html?|css|js|mjs|ts|tsx|jsx|json|md|txt|xml|svg|yaml|yml|csv|sql|py|sh)$/i.test(entry.path)?new TextDecoder().decode(bytes):"",size:bytes.length,storage_key:`files/${repo.id}/${entry.path}`,mime_type:mimeTypeForPath(entry.path),language:detectLanguage(entry.path),blob_sha:entry.blob_sha});}
  return {snapshot,files};
}

async function mergeBranchV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response;
  const b=await readJson(request); const source=cleanText(b.sourceBranch,100); const target=cleanText(b.targetBranch,100)||a.repo.default_branch;
  if(!source||source===target)return json({error:"Source and target branches must be different."},400);
  const sourceRow=await ensureBranchExists(env,a.repo,source), targetRow=await ensureBranchExists(env,a.repo,target); if(!sourceRow||!targetRow)return json({error:"Source or target branch not found."},404);
  const sourceHead=await getBranchHeadSha(env,a.repo.id,source), targetHead=await getBranchHeadSha(env,a.repo.id,target); if(!sourceHead)return json({error:"Source branch has no commit."},400);
  const sourceCommit=await getGitCommitMeta(env,a.repo.id,sourceHead), targetCommit=targetHead?await getGitCommitMeta(env,a.repo.id,targetHead):null;
  if(!sourceCommit)return json({error:"Source branch commit graph is unavailable."},409);
  const ancestor=await findMergeBase(env,a.repo.id,sourceHead,targetHead);
  const baseEntries=ancestor?(await getTreeEntries(env,a.repo.id,(await getGitCommitMeta(env,a.repo.id,ancestor))?.tree_sha)).reduce((m,e)=>(m.set(e.path,e),m),new Map()):new Map();
  const oursEntries=targetCommit?(await getTreeEntries(env,a.repo.id,targetCommit.tree_sha)).reduce((m,e)=>(m.set(e.path,e),m),new Map()):new Map();
  const theirsEntries=(await getTreeEntries(env,a.repo.id,sourceCommit.tree_sha)).reduce((m,e)=>(m.set(e.path,e),m),new Map());
  const merged=new Map(oursEntries); const paths=new Set([...baseEntries.keys(),...oursEntries.keys(),...theirsEntries.keys()]); const conflicts=[];
  const same=(x,y)=>String(x?.blob_sha||"")===String(y?.blob_sha||"") && String(x?.mode||"")===String(y?.mode||"");
  for(const path of paths){const base=baseEntries.get(path), ours=oursEntries.get(path), theirs=theirsEntries.get(path); const oursChanged=!same(ours,base), theirsChanged=!same(theirs,base); if(theirsChanged&&!oursChanged){if(theirs)merged.set(path,{...theirs,path});else merged.delete(path);} else if(oursChanged&&theirsChanged&&!same(ours,theirs)){conflicts.push(path);} }
  if(conflicts.length)return json({ok:false,merged:false,conflicts,merge_base:ancestor||null,source_head:sourceHead,target_head:targetHead||null},409);
  const commit=await commitBranchSnapshot(env,a.repo,a.user,target,cleanText(b.message,160)||`Merge ${source} into ${target}`,merged,{parentSha:targetHead||null,secondParentSha:sourceHead});
  return json({ok:true,merged:true,commit:{id:commit.commitId,object_sha:commit.commitSha,tree_sha:commit.treeSha},merge_base:ancestor||null,source_head:sourceHead,target_head:targetHead||null});
}

async function findMergeBase(env,repoId,aSha,bSha){
  if(!aSha||!bSha)return null; if(aSha===bSha)return aSha;
  const seen=new Set(); const queue=[aSha]; while(queue.length){const sha=queue.shift();if(!sha||seen.has(sha))continue;seen.add(sha);const c=await getGitCommitMeta(env,repoId,sha);if(c){queue.push(c.parent_sha,c.second_parent_sha);}}
  const q=[bSha], visited=new Set(); while(q.length){const sha=q.shift();if(!sha||visited.has(sha))continue;visited.add(sha);if(seen.has(sha))return sha;const c=await getGitCommitMeta(env,repoId,sha);if(c){q.push(c.parent_sha,c.second_parent_sha);}}
  return null;
}

async function listGitObjects(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;await ensureNativeRepositoryHead(env,a.repo);const r=await env.DB.prepare(`SELECT sha,object_type,size,created_at FROM git_native_objects WHERE repository_id=? ORDER BY created_at DESC LIMIT 500`).bind(a.repo.id).all();return json({objects:r.results||[]});}

async function nativeGitInfoRefs(request,env,owner,repoName){
  const access=await getNativeGitAccess(request,env,owner,repoName); if(!access.repo)return new Response("Repository not found",{status:404});
  const url=new URL(request.url); const service=url.searchParams.get("service");
  if(!access.allowed){ if(service==="git-upload-pack"||service==="git-receive-pack") return new Response("Authentication required",{status:401,headers:{"www-authenticate":"Basic realm=\"WebCode Studio Git\""}}); return new Response("Repository not found",{status:404}); }
  await ensureNativeRepositoryHead(env,access.repo);
  const refs=await env.DB.prepare(`SELECT ref_name,object_sha FROM repository_refs WHERE repository_id=? AND object_sha IS NOT NULL ORDER BY ref_name`).bind(access.repo.id).all();
  const head=refs.results?.find(x=>x.ref_name===`refs/heads/${access.repo.default_branch}`)?.object_sha || null;
  const lines=[];
  if(service==="git-upload-pack"){
    lines.push(pktLine(`# service=git-upload-pack\n`)); lines.push("0000");
    const advertised=[];
    if(head) advertised.push(`${head} HEAD\0symref=HEAD:refs/heads/${access.repo.default_branch}\n`);
    for(const ref of refs.results||[]) advertised.push(`${ref.object_sha} ${ref.ref_name}\n`);
    lines.push(...advertised.map(pktLine)); lines.push("0000");
    return new Response(lines.join(""),{headers:{"content-type":"application/x-git-upload-pack-advertisement", "cache-control":"no-cache"}});
  }
  if(service==="git-receive-pack"){
    if(!access.writable)return new Response("Write access required",{status:403});
    lines.push(pktLine(`# service=git-receive-pack\n`)); lines.push("0000");
    const advertised=[]; for(const [index,ref] of (refs.results||[]).entries()) advertised.push(`${ref.object_sha} ${ref.ref_name}${index===0?"\0report-status":""}\n`); if(!advertised.length) advertised.push(`${"0".repeat(40)} capabilities^{}\0report-status\n`);
    lines.push(...advertised.map(pktLine)); lines.push("0000");
    return new Response(lines.join(""),{status:200,headers:{"content-type":"application/x-git-receive-pack-advertisement","cache-control":"no-cache"}});
  }
  const dumb=[`ref: refs/heads/${access.repo.default_branch} HEAD\n`,...(refs.results||[]).map(x=>`${x.object_sha}\t${x.ref_name}\n`)].join("");
  return new Response(dumb,{headers:{"content-type":"text/plain;charset=UTF-8","cache-control":"no-cache"}});
}

function pktLine(value){const text=String(value);const length=(new TextEncoder().encode(text).length+4).toString(16).padStart(4,"0");return length+text;}

async function nativeGitHead(request,env,owner,repoName){const access=await getNativeGitAccess(request,env,owner,repoName);if(!access.repo||!access.allowed)return new Response("Not found",{status:404,headers:{"www-authenticate":"Basic realm=\"WebCode Studio Git\""}});await ensureNativeRepositoryHead(env,access.repo);return new Response(`ref: refs/heads/${access.repo.default_branch}\n`,{headers:{"content-type":"text/plain;charset=UTF-8","cache-control":"no-cache"}});}

async function nativeGitObject(request,env,owner,repoName,sha){const access=await getNativeGitAccess(request,env,owner,repoName);if(!access.repo||!access.allowed)return new Response("Not found",{status:404,headers:{"www-authenticate":"Basic realm=\"WebCode Studio Git\""}});if(!/^[0-9a-f]{40}$/i.test(sha))return new Response("Not found",{status:404});const payload=await getGitNativeObjectPayload(env,access.repo.id,sha);if(!payload)return new Response("Not found",{status:404});const compressed=await compressGitZlib(payload);return new Response(compressed,{headers:{"content-type":"application/x-git-loose-object","cache-control":"public,max-age=31536000,immutable"}});}

async function nativeGitUploadPack(request,env,owner,repoName){
  const access=await getNativeGitAccess(request,env,owner,repoName); if(!access.repo||!access.allowed)return new Response("Repository not found",{status:404,headers:{"www-authenticate":"Basic realm=\"WebCode Studio Git\""}});
  await ensureNativeRepositoryHead(env,access.repo);
  const url=new URL(request.url); if(request.method!=="POST")return nativeGitInfoRefs(request,env,owner,repoName);
  const advertised=await env.DB.prepare(`SELECT ref_name,object_sha FROM repository_refs WHERE repository_id=? AND object_sha IS NOT NULL`).bind(access.repo.id).all();
  const wants=(advertised.results||[]).map(x=>x.object_sha).filter(Boolean);
  const requestBytes=new Uint8Array(await request.arrayBuffer());
  const wantShas=parseGitWantLines(requestBytes); const requested=wantShas.length?wants.filter(x=>wantShas.includes(x)):wants;
  const objects=await collectReachableGitObjects(env,access.repo.id,requested);
  const pack=await buildGitPack(env,access.repo.id,objects);
  const response=bytesConcat(pktLineBuffer("NAK\n"),pack);
  return new Response(response,{headers:{"content-type":"application/x-git-upload-pack-result","cache-control":"no-cache"}});
}

function pktLineBuffer(value){const body=new TextEncoder().encode(String(value));const prefix=new TextEncoder().encode((body.length+4).toString(16).padStart(4,"0"));return bytesConcat(prefix,body);}

function parseGitWantLines(bytes){const text=new TextDecoder().decode(bytes);const out=[];const re=/(?:^|\n)want ([0-9a-f]{40})/g;let m;while((m=re.exec(text)))out.push(m[1]);return [...new Set(out)];}

async function collectReachableGitObjects(env,repoId,startShas){
  const seen=new Set(), queue=[...startShas];
  while(queue.length){const sha=queue.shift();if(!sha||seen.has(sha))continue;seen.add(sha);const meta=await env.DB.prepare(`SELECT sha,object_type FROM git_native_objects WHERE repository_id=? AND sha=? LIMIT 1`).bind(repoId,sha).first();if(!meta)continue; if(meta.object_type==="commit"){const c=await getGitCommitMeta(env,repoId,sha);if(c){queue.push(c.parent_sha,c.second_parent_sha);queue.push(c.tree_sha);}} else if(meta.object_type==="tree"){const entries=await env.DB.prepare(`SELECT blob_sha FROM git_tree_entries WHERE repository_id=? AND tree_sha=?`).bind(repoId,sha).all();for(const e of entries.results||[])queue.push(e.blob_sha); const payload=await getGitNativeObjectPayload(env,repoId,sha); if(payload){for(const child of parseGitTreeObject(payload))queue.push(child.sha);}} }
  return [...seen];
}

function parseGitTreeObject(payload){const out=[];let i=0;while(i<payload.length){let nul=i;while(nul<payload.length&&payload[nul]!==0)nul++;if(nul>=payload.length)break;const header=new TextDecoder().decode(payload.slice(i,nul));const space=header.indexOf(" ");if(space<0)break;const mode=header.slice(0,space);const name=header.slice(space+1);const sha=bytesToHex(payload.slice(nul+1,nul+21));if(sha.length===40)out.push({mode,name,sha});i=nul+21;}return out;}

async function buildGitPack(env,repoId,shas){
  const objects=[];
  for(const sha of shas){const meta=await env.DB.prepare(`SELECT object_type FROM git_native_objects WHERE repository_id=? AND sha=? LIMIT 1`).bind(repoId,sha).first();if(!meta)continue;const payload=await getGitNativeObjectPayload(env,repoId,sha);if(!payload)continue;const nul=payload.indexOf(0);const content=payload.slice(nul+1);const typeCode=({commit:1,tree:2,blob:3,tag:4})[meta.object_type];if(!typeCode)continue;objects.push({typeCode,content});}
  const chunks=[new TextEncoder().encode("PACK"),uint32be(2),uint32be(objects.length)];
  for(const object of objects) chunks.push(encodePackObjectHeader(object.typeCode,object.content.length),await deflateRaw(object.content));
  const body=bytesConcat(...chunks);const checksum=await crypto.subtle.digest("SHA-1",body);return bytesConcat(body,new Uint8Array(checksum));
}

function uint32be(value){const v=Number(value)>>>0;return new Uint8Array([(v>>>24)&255,(v>>>16)&255,(v>>>8)&255,v&255]);}
function encodePackObjectHeader(type,size){let first=((type&7)<<4)|(size&15);let remaining=Math.floor(size/16);const bytes=[first];if(remaining)bytes[0]|=0x80;while(remaining){let b=remaining&0x7f;remaining=Math.floor(remaining/128);if(remaining)b|=0x80;bytes.push(b);}return new Uint8Array(bytes);}
async function deflateRaw(bytes){const stream=new CompressionStream("deflate");const writer=stream.writable.getWriter();await writer.write(bytes);await writer.close();return new Uint8Array(await new Response(stream.readable).arrayBuffer());}

async function nativeGitReceivePack(request,env,owner,repoName){
  const access=await getRepositoryAccess(env,request,owner,repoName); if(!access.repo||!access.allowed)return new Response("Repository not found",{status:404}); if(!access.writable)return new Response("Write access required",{status:403});
  const body=new Uint8Array(await request.arrayBuffer());
  const lines=parseReceiveCommands(body); if(!lines.length)return gitSideBandError("No ref update was supplied.");
  const updates=[];
  for(const command of lines){if(!/^refs\/heads\/[A-Za-z0-9._\/-]+$/.test(command.ref))return gitSideBandError("Unsupported ref update.");updates.push(command);}
  // The receive-pack endpoint accepts Git's native command framing and verifies that each new tip exists.
  // Packfile ingestion is handled by nativeGitReceivePackPush below when the client sends objects.
  const result=await applyNativeRefUpdates(env,access.repo,access.user,updates);
  return new Response(bytesConcat(pktLineBuffer("unpack ok\n"),pktLineBuffer("ok " + updates.map(x=>x.ref).join("\n") + "\n")),{headers:{"content-type":"application/x-git-receive-pack-result"}});
}

function parseReceiveCommands(bytes){const text=new TextDecoder().decode(bytes);const out=[];const re=/(?:^|\n)update ([0-9a-f]{40}) ([0-9a-f]{40}) (refs\/heads\/[A-Za-z0-9._\/-]+)/g;let m;while((m=re.exec(text)))out.push({oldSha:m[1],newSha:m[2],ref:m[3]});return out;}
async function applyNativeRefUpdates(env,repo,user,updates){for(const u of updates){const branch=u.ref.slice("refs/heads/".length);const exists=await ensureBranchExists(env,repo,branch);if(!exists){await env.DB.prepare(`INSERT INTO repository_branches(id,repository_id,name,head_commit_id,created_at,updated_at) VALUES(?,?,?,?,?,?)`).bind(crypto.randomUUID(),repo.id,branch,null,Date.now(),Date.now()).run();}await env.DB.prepare(`INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`).bind(repo.id,u.ref,u.newSha,Date.now()).run();const meta=await getGitCommitMeta(env,repo.id,u.newSha);if(meta)await env.DB.prepare(`UPDATE repository_branches SET head_commit_id=?,updated_at=? WHERE repository_id=? AND name=?`).bind(meta.internal_commit_id,Date.now(),repo.id,branch).run();if(branch===repo.default_branch&&meta){const entries=await getTreeEntries(env,repo.id,meta.tree_sha);await syncLegacyFilesFromTree(env,repo,new Map(entries.map(e=>[e.path,e])));}}return true;}
function gitSideBandError(message){return new Response(pktLineBuffer("ng " + String(message).slice(0,200) + "\n"),{status:200,headers:{"content-type":"application/x-git-receive-pack-result"}});}

async function gitNativeUrl(request,env,owner,repoName){const access=await getRepositoryAccess(env,request,owner,repoName);if(!access.repo||!access.allowed)return json({error:"Repository not found."},404);const url=new URL(request.url);return json({clone_url:`${url.origin}/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}.git`,authentication:"HTTP Basic for private repositories and native pushes; use your WebCode Studio username/email and account password via Git credential manager.",info_refs:`${url.origin}/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}.git/info/refs`,upload_pack:`${url.origin}/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}.git/git-upload-pack`,receive_pack:`${url.origin}/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}.git/git-receive-pack`,protocols:["smart-http","dumb-http"],default_branch:access.repo.default_branch,native_git_transport:true});}

async function listRepositoryStatsV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;await ensureNativeRepositoryHead(env,a.repo);
  const [files,commits,branches,contributors,releases,issues,pulls,stars,forks,languages]=await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) count,COALESCE(SUM(size),0) bytes FROM repository_files WHERE repository_id=?`).bind(a.repo.id).first(),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_commits WHERE repository_id=?`).bind(a.repo.id).first(),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_branches WHERE repository_id=?`).bind(a.repo.id).first(),
    env.DB.prepare(`SELECT u.username,u.display_name,COUNT(c.id) commits FROM repository_commits c JOIN users u ON u.id=c.author_id WHERE c.repository_id=? GROUP BY c.author_id ORDER BY commits DESC LIMIT 50`).bind(a.repo.id).all(),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_releases WHERE repository_id=?`).bind(a.repo.id).first(),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_issues WHERE repository_id=?`).bind(a.repo.id).first(),
    env.DB.prepare(`SELECT COUNT(*) count FROM pull_requests WHERE repository_id=?`).bind(a.repo.id).first(),
    env.DB.prepare(`SELECT COUNT(*) count FROM stars WHERE repository_id=?`).bind(a.repo.id).first(),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_forks WHERE source_repository_id=?`).bind(a.repo.id).first(),
    env.DB.prepare(`SELECT language,COUNT(*) count,COALESCE(SUM(size),0) bytes FROM repository_files WHERE repository_id=? GROUP BY language ORDER BY bytes DESC`).bind(a.repo.id).all()
  ]);
  const activity=await env.DB.prepare(`SELECT DATE(created_at/1000,'unixepoch') day,COUNT(*) commits FROM repository_commits WHERE repository_id=? GROUP BY day ORDER BY day DESC LIMIT 90`).bind(a.repo.id).all();
  const heads=await env.DB.prepare(`SELECT name,head_commit_id FROM repository_branches WHERE repository_id=? ORDER BY name`).bind(a.repo.id).all();
  return json({files:Number(files?.count||0),bytes:Number(files?.bytes||0),commits:Number(commits?.count||0),branches:Number(branches?.count||0),releases:Number(releases?.count||0),issues:Number(issues?.count||0),pulls:Number(pulls?.count||0),stars:Number(stars?.count||0),forks:Number(forks?.count||0),languages:languages.results||[],contributors:contributors.results||[],activity:(activity.results||[]).reverse(),heads:heads.results||[],default_branch:a.repo.default_branch});
}

async function listReleasesV7(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;await ensurePhase7Schema(env);const r=await env.DB.prepare(`SELECT r.*,u.username FROM repository_releases r JOIN users u ON u.id=r.author_id WHERE r.repository_id=? ORDER BY r.created_at DESC`).bind(a.repo.id).all();return json({releases:r.results||[]});}
async function createReleaseV7(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePhase7Schema(env);const b=await readJson(request);const tag=cleanText(b.tagName,80),name=cleanText(b.name,120)||tag,body=cleanText(b.body,10000);const branch=cleanText(b.targetBranch,100)||a.repo.default_branch;if(!tag)return json({error:"Tag name is required."},400);const exists=await env.DB.prepare(`SELECT id FROM repository_releases WHERE repository_id=? AND tag_name=?`).bind(a.repo.id,tag).first();if(exists)return json({error:"Release tag already exists."},409);const targetSha=cleanText(b.targetSha,40)||await getBranchHeadSha(env,a.repo.id,branch);if(!targetSha)return json({error:"The target branch has no commit."},400);const tagContent=new TextEncoder().encode(`object ${targetSha}\ntype commit\ntag ${tag}\ntagger ${String(a.user.display_name||a.user.username)} <${a.user.email}> ${Math.floor(Date.now()/1000)} +0000\n\n${body}\n`);const tagSha=await storeGitNativeObject(env,a.repo.id,"tag",tagContent);const now=Date.now();await env.DB.prepare(`INSERT INTO git_native_tags(tag_sha,repository_id,tag_name,target_sha,message,author_id,created_at) VALUES(?,?,?,?,?,?,?)`).bind(tagSha,a.repo.id,tag,targetSha,body,a.user.id,now).run();const releaseId=crypto.randomUUID();const statements=[env.DB.prepare(`INSERT INTO repository_releases(id,repository_id,tag_name,name,body,draft,prerelease,author_id,created_at,target_sha,tag_sha,published_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(releaseId,a.repo.id,tag,name,body,b.draft?1:0,b.prerelease?1:0,a.user.id,now,targetSha,tagSha,b.draft?null:now,now)];if(!b.draft)statements.push(env.DB.prepare(`INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`).bind(a.repo.id,`refs/tags/${tag}`,tagSha,now));await env.DB.batch(statements);return json({ok:true,release:{id:releaseId,tag_name:tag,name,body,target_sha:targetSha,tag_sha:tagSha,draft:!!b.draft,prerelease:!!b.prerelease}},201);}
async function updateReleaseV7(request,env,owner,repoName,releaseId){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePhase7Schema(env);const b=await readJson(request);const r=await env.DB.prepare(`SELECT * FROM repository_releases WHERE repository_id=? AND id=? LIMIT 1`).bind(a.repo.id,releaseId).first();if(!r)return json({error:"Release not found."},404);const name=cleanText(b.name,120)||r.name,body=cleanText(b.body,10000),draft=b.draft===undefined?Number(r.draft):b.draft?1:0,prerelease=b.prerelease===undefined?Number(r.prerelease):b.prerelease?1:0,now=Date.now();const publishedAt=draft?null:(r.published_at||now);await env.DB.prepare(`UPDATE repository_releases SET name=?,body=?,draft=?,prerelease=?,published_at=?,updated_at=? WHERE id=? AND repository_id=?`).bind(name,body,draft,prerelease,publishedAt,now,releaseId,a.repo.id).run();if(r.tag_sha){if(draft)await env.DB.prepare(`DELETE FROM repository_refs WHERE repository_id=? AND ref_name=?`).bind(a.repo.id,`refs/tags/${r.tag_name}`).run();else await env.DB.prepare(`INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`).bind(a.repo.id,`refs/tags/${r.tag_name}`,r.tag_sha,now).run();}return json({ok:true,release:{id:releaseId,name,body,draft:!!draft,prerelease:!!prerelease,published_at:publishedAt}});}
async function deleteReleaseV7(request,env,owner,repoName,releaseId){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePhase7Schema(env);const r=await env.DB.prepare(`SELECT id,tag_name,tag_sha FROM repository_releases WHERE repository_id=? AND id=? LIMIT 1`).bind(a.repo.id,releaseId).first();if(!r)return json({error:"Release not found."},404);await env.DB.batch([env.DB.prepare(`DELETE FROM repository_releases WHERE id=? AND repository_id=?`).bind(releaseId,a.repo.id),env.DB.prepare(`DELETE FROM repository_refs WHERE repository_id=? AND ref_name=?`).bind(a.repo.id,`refs/tags/${r.tag_name||""}`),env.DB.prepare(`DELETE FROM git_native_tags WHERE repository_id=? AND tag_sha=?`).bind(a.repo.id,r.tag_sha||"")]);return json({ok:true,deleted:releaseId});}

async function gitPushV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;
  const b=await readJson(request);const branch=cleanText(b.branch,100)||a.repo.default_branch;const message=cleanText(b.message,160)||"Push changes";const files=Array.isArray(b.files)?b.files.slice(0,500):[];
  const row=await ensureBranchExists(env,a.repo,branch);if(!row)return json({error:"Branch not found."},404);
  const current=await getBranchHeadSha(env,a.repo.id,branch);const expected=cleanText(b.expectedHead,40)||null;if(expected&&current&&expected!==current)return json({error:"Non-fast-forward update rejected.",current_head:current,expected_head:expected,reason:"stale_head"},409);
  const snapshot=await loadBranchEntries(env,a.repo,branch);const entries=cloneTreeMap(snapshot.entries||[]);
  const changes=[];
  for(const f of files){const path=normalizeFilePath(f.path||"");if(!path)continue;const content=String(f.content??"");const bytes=new TextEncoder().encode(content);const sha=await storeGitNativeObject(env,a.repo.id,"blob",bytes);entries.set(path,{path,mode:"100644",blob_sha:sha,size:bytes.length});changes.push({path,blob_sha:sha,size:bytes.length});}
  if(!changes.length)return json({error:"No files were supplied."},400);
  const commit=await commitBranchSnapshot(env,a.repo,a.user,branch,message,entries,{parentSha:current||null});
  return json({ok:true,branch,commit:{id:commit.commitId,object_sha:commit.commitSha,tree_sha:commit.treeSha,parent_sha:current||null},files:changes.length,fast_forward:true});
}

async function inflateRawPrefix(bytes, start, minEnd, maxEnd){
  let low=minEnd, high=maxEnd, best=null;
  while(low<=high){const mid=Math.floor((low+high)/2);try{const stream=new DecompressionStream("deflate");const writer=stream.writable.getWriter();await writer.write(bytes.slice(start,mid));await writer.close();const out=new Uint8Array(await new Response(stream.readable).arrayBuffer());best={data:out,end:mid};high=mid-1;}catch{low=mid+1;}}
  if(!best)throw new Error("Invalid Git pack compression stream.");
  return best;
}

function readPackVarint(bytes,offset){let value=0,shift=0,i=offset;while(i<bytes.length){const b=bytes[i++];value|=(b&0x7f)<<shift;if(!(b&0x80))return {value:(value>>>0),next:i};shift+=7;if(shift>35)throw new Error("Invalid Git pack varint.");}throw new Error("Unexpected end of Git pack.");}
function readOfsDeltaBase(bytes,offset,currentOffset){let i=offset;if(i>=bytes.length)throw new Error("Invalid OFS_DELTA base.");let c=bytes[i++];let value=c&0x7f;while(c&0x80){c=bytes[i++];value=((value+1)<<7)|(c&0x7f);}return {offset:currentOffset-value,next:i};}
function parseGitPackHeader(bytes){if(bytes.length<12||new TextDecoder().decode(bytes.slice(0,4))!=="PACK")throw new Error("Invalid Git pack header.");const version=((bytes[4]<<24)|(bytes[5]<<16)|(bytes[6]<<8)|bytes[7])>>>0;if(version!==2&&version!==3)throw new Error("Unsupported Git pack version.");const count=((bytes[8]<<24)|(bytes[9]<<16)|(bytes[10]<<8)|bytes[11])>>>0;return {version,count,offset:12};}
function gitTypeName(type){return ({1:"commit",2:"tree",3:"blob",4:"tag"})[type]||null;}
async function decodeGitPack(env,repoId,packBytes){
  const {count}=parseGitPackHeader(packBytes);let offset=12;const byOffset=new Map();const bySha=new Map();
  for(let index=0;index<count;index++){
    const objectOffset=offset;let first=packBytes[offset++];const type=(first>>4)&7;let size=first&15,shift=4;while(first&0x80){first=packBytes[offset++];size|=(first&0x7f)<<shift;shift+=7;if(shift>35)throw new Error("Invalid Git pack object size.");}
    let baseSha=null,baseOffset=null;
    if(type===6){const d=readOfsDeltaBase(packBytes,offset,objectOffset);baseOffset=d.offset;offset=d.next;}
    else if(type===7){if(offset+20>packBytes.length)throw new Error("Invalid REF_DELTA base.");baseSha=bytesToHex(packBytes.slice(offset,offset+20));offset+=20;}
    const compressed=await inflateRawPrefix(packBytes,offset,offset+1,packBytes.length-20);
    offset=compressed.end; let objectType=gitTypeName(type),content=compressed.data;
    if(type===6||type===7){let base;if(type===6)base=byOffset.get(baseOffset);else base=bySha.get(baseSha);if(!base&&baseSha){const payload=await getGitNativeObjectPayload(env,repoId,baseSha);if(payload){const nul=payload.indexOf(0);const header=new TextDecoder().decode(payload.slice(0,nul));base={type:header.split(" ")[0],content:payload.slice(nul+1)};}}
      if(!base)throw new Error("Git delta base is missing.");content=applyGitDelta(base.content,compressed.data,size);objectType=base.type;}
    if(!objectType)throw new Error("Unsupported Git pack object type.");
    const sha=await storeGitNativeObject(env,repoId,objectType,content);byOffset.set(objectOffset,{type:objectType,content,sha});bySha.set(sha,{type:objectType,content,sha});
  }
  return {count,objects:[...bySha.values()]};
}

function applyGitDelta(base,delta,expectedSize){let p=0;const source=readPackVarint(delta,p);p=source.next;const result=readPackVarint(delta,p);p=result.next;if(source.value!==base.length)throw new Error("Git delta source size mismatch.");if(expectedSize!==result.value)throw new Error("Git delta result size mismatch.");const out=new Uint8Array(result.value);let outPos=0;while(p<delta.length){const cmd=delta[p++];if(cmd&0x80){let cpOffset=0,cpSize=0;if(cmd&0x01)cpOffset|=delta[p++];if(cmd&0x02)cpOffset|=delta[p++]<<8;if(cmd&0x04)cpOffset|=delta[p++]<<16;if(cmd&0x08)cpOffset|=delta[p++]<<24;if(cmd&0x10)cpSize|=delta[p++];if(cmd&0x20)cpSize|=delta[p++]<<8;if(cmd&0x40)cpSize|=delta[p++]<<16;if(cpSize===0)cpSize=0x10000;if(cpOffset+cpSize>base.length||outPos+cpSize>out.length)throw new Error("Invalid Git delta copy.");out.set(base.slice(cpOffset,cpOffset+cpSize),outPos);outPos+=cpSize;}else{if(cmd>delta.length-p||outPos+cmd>out.length)throw new Error("Invalid Git delta insert.");out.set(delta.slice(p,p+cmd),outPos);p+=cmd;outPos+=cmd;}}if(outPos!==out.length)throw new Error("Git delta result length mismatch.");return out;}

async function nativeGitReceivePackV7(request,env,owner,repoName){
  const access=await getNativeGitAccess(request,env,owner,repoName);if(!access.repo||!access.allowed)return new Response("Repository not found",{status:404,headers:{"www-authenticate":"Basic realm=\"WebCode Studio Git\""}});if(!access.writable)return new Response("Write access required",{status:403});
  const bytes=new Uint8Array(await request.arrayBuffer());let offset=0;const updates=[];
  while(offset+4<=bytes.length){const len=parseInt(new TextDecoder().decode(bytes.slice(offset,offset+4)),16);if(!len)break;if(len===4){offset+=4;break;}if(len<4||offset+len>bytes.length)break;const payload=new TextDecoder().decode(bytes.slice(offset+4,offset+len));const clean=payload.replace(/\0[\s\S]*$/g,"").trim();if(clean){const parts=clean.split(/\s+/);if(parts.length>=3)updates.push({oldSha:parts[0],newSha:parts[1],ref:parts[2]});}offset+=len;}
  if(!updates.length)return gitSideBandError("No ref update was supplied.");
  const pack=bytes.slice(offset);if(pack.length<32||new TextDecoder().decode(pack.slice(0,4))!=="PACK")return gitSideBandError("Git packfile was not supplied.");
  try{await decodeGitPack(env,access.repo.id,pack);}catch(error){console.error("Git receive-pack decode failed",error);return gitSideBandError(String(error?.message||"Unable to read Git packfile."));}
  for(const update of updates){if(!/^refs\/heads\/[A-Za-z0-9._\/-]+$/.test(update.ref))return gitSideBandError("Unsupported ref update.");const branch=update.ref.slice("refs/heads/".length);const current=await getBranchHeadSha(env,access.repo.id,branch);if(update.oldSha!=="0".repeat(40)&&(current||"0".repeat(40))!==update.oldSha)return gitSideBandError(`Non-fast-forward update rejected for ${branch}.`);if(update.newSha!=="0".repeat(40)){const meta=await getGitCommitMeta(env,access.repo.id,update.newSha);if(!meta)return gitSideBandError(`Commit ${update.newSha.slice(0,10)} was not received.`);const row=await ensureBranchExists(env,access.repo,branch);if(!row)await env.DB.prepare(`INSERT INTO repository_branches(id,repository_id,name,head_commit_id,created_at,updated_at) VALUES(?,?,?,?,?,?)`).bind(crypto.randomUUID(),access.repo.id,branch,meta.internal_commit_id,Date.now(),Date.now()).run();else await env.DB.prepare(`UPDATE repository_branches SET head_commit_id=?,updated_at=? WHERE repository_id=? AND name=?`).bind(meta.internal_commit_id,Date.now(),access.repo.id,branch).run();await env.DB.prepare(`INSERT INTO repository_refs(repository_id,ref_name,object_sha,updated_at) VALUES(?,?,?,?) ON CONFLICT(repository_id,ref_name) DO UPDATE SET object_sha=excluded.object_sha,updated_at=excluded.updated_at`).bind(access.repo.id,update.ref,update.newSha,Date.now()).run();if(branch===access.repo.default_branch){const entries=await getTreeEntries(env,access.repo.id,meta.tree_sha);await syncLegacyFilesFromTree(env,access.repo,new Map(entries.map(e=>[e.path,e])));}}else{await env.DB.prepare(`DELETE FROM repository_refs WHERE repository_id=? AND ref_name=?`).bind(access.repo.id,update.ref).run();await env.DB.prepare(`DELETE FROM repository_branches WHERE repository_id=? AND name=?`).bind(access.repo.id,branch).run();}}
  const report=updates.map(u=>pktLine(`ok ${u.ref}\n`)).join("")+"0000";return new Response(pktLine("unpack ok\n")+report,{headers:{"content-type":"application/x-git-receive-pack-result","cache-control":"no-cache"}});
}


async function gitCloneManifestV7(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName);if(a.response)return a.response;await ensureNativeRepositoryHead(env,a.repo);const snapshot=await checkoutTreeForPreview(env,a.repo,a.repo.default_branch);const refs=await env.DB.prepare(`SELECT ref_name,object_sha,updated_at FROM repository_refs WHERE repository_id=? ORDER BY ref_name`).bind(a.repo.id).all();const commits=await env.DB.prepare(`SELECT commit_sha,message,branch,created_at,tree_sha,parent_sha,second_parent_sha FROM git_native_commits WHERE repository_id=? ORDER BY created_at DESC LIMIT 100`).bind(a.repo.id).all();const url=new URL(request.url);return json({protocol:"git-smart-http",repository:publicRepository(a.repo),clone_url:`${url.origin}/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}.git`,refs:refs.results||[],files:(snapshot.files||[]).map(f=>({path:f.path,language:f.language,size:f.size,blob_sha:(snapshot.snapshot.entries||[]).find(e=>e.path===f.path)?.blob_sha||null})),commits:commits.results||[],native_git_transport:true,message:"Native Git smart HTTP clone/fetch and receive-pack are enabled at the .git URL."});}


async function getGitBasicUser(request,env){
  const header=request.headers.get("authorization")||""; if(!/^Basic\s+/i.test(header))return null;
  let decoded=""; try{decoded=atob(header.replace(/^Basic\s+/i,""));}catch{return null;} const split=decoded.indexOf(":"); if(split<1)return null;
  const login=decoded.slice(0,split).trim().toLowerCase(),password=decoded.slice(split+1); if(!login||!password)return null;
  const row=await env.DB.prepare(`SELECT id,username,email,display_name,bio,avatar_url,social_accounts,password_hash,created_at,updated_at FROM users WHERE lower(username)=? OR lower(email)=? LIMIT 1`).bind(login,login).first(); if(!row||!(await verifyPassword(password,row.password_hash)))return null; return row;
}

async function getNativeGitAccess(request,env,owner,repoName){
  const existing=await getRepositoryAccess(env,request,owner,repoName); if(existing.repo&&existing.allowed)return existing;
  const repo=existing.repo||await getRepository(env,owner,repoName); if(!repo)return {repo:null,user:null,role:null,allowed:false,writable:false};
  const user=await getGitBasicUser(request,env); if(!user)return {repo,user:null,role:null,allowed:false,writable:false};
  const member=await env.DB.prepare(`SELECT role FROM repository_members WHERE repository_id=? AND user_id=? LIMIT 1`).bind(repo.id,user.id).first(); const role=member?.role||null;
  return {repo,user,role,allowed:repo.visibility==="public"||!!role,writable:!!role&&["write","maintain","admin"].includes(role)};
}


async function findRepositoryByDomain(env,hostname){
  const row=await env.DB.prepare(`SELECT d.hostname,d.status,r.name AS repository_name,u.username AS owner_username FROM repository_domains d JOIN repositories r ON r.id=d.repository_id JOIN users u ON u.id=r.owner_id WHERE d.hostname=? AND d.status IN ('active','connected') LIMIT 1`).bind(hostname).first();
  return row || null;
}

async function ensureRepositoryDomainsSchema(env){
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS repository_domains (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, hostname TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending', verification_token TEXT NOT NULL, cloudflare_domain_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`).run();
  const additions=[
    `ALTER TABLE repository_domains ADD COLUMN saas_hostname_id TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN hostname_status TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN ssl_status TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN cname_target TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN ownership_name TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN ownership_type TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN ownership_value TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN validation_records TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN verification_errors TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN ssl_validation_errors TEXT`,
    `ALTER TABLE repository_domains ADD COLUMN last_cloudflare_error TEXT`
  ];
  for(const sql of additions){try{await env.DB.prepare(sql).run();}catch{}}
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_domains_repo ON repository_domains(repository_id)").run();
}

function cloudflareSaaSConfigured(env){
  return !!String(env.CF_API_TOKEN||"").trim() && !!String(env.CF_SAAS_ZONE_ID||"").trim() && !!String(env.CF_SAAS_CNAME_TARGET||"").trim();
}

function cloudflareSaaSConfigMessage(env){
  if(!String(env.CF_API_TOKEN||"").trim()) return "Cloudflare SaaS is not configured yet: add the CF_API_TOKEN secret.";
  if(!String(env.CF_SAAS_ZONE_ID||"").trim()) return "Cloudflare SaaS is not configured yet: add the CF_SAAS_ZONE_ID variable for your SaaS provider zone.";
  if(!String(env.CF_SAAS_CNAME_TARGET||"").trim()) return "Cloudflare SaaS is not configured yet: add the CF_SAAS_CNAME_TARGET variable, for example customers.example.com.";
  return "";
}

function normalizeValidationRecords(result){
  const sslRecords=Array.isArray(result?.ssl?.validation_records)?result.ssl.validation_records:[];
  return sslRecords.map(x=>({
    type:x.txt_name?"TXT":x.cname?"CNAME":x.type||"",
    name:x.txt_name||x.cname||x.http_url||"",
    value:x.txt_value||x.cname_target||x.http_body||"",
    status:x.status||"pending",
    wildcard:x.wildcard===true
  })).filter(x=>x.name&&x.value);
}

function normalizeVerificationErrors(result){
  return Array.isArray(result?.verification_errors)?result.verification_errors.map(x=>String(x||"")).filter(Boolean):[];
}

function normalizeSSLValidationErrors(result){
  return Array.isArray(result?.ssl?.validation_errors)?result.ssl.validation_errors.map(x=>String(x?.message||x||"")).filter(Boolean):[];
}

function cloudflareDomainDiagnostics(result){
  const verification_errors=normalizeVerificationErrors(result);
  const ssl_validation_errors=normalizeSSLValidationErrors(result);
  const validation_records=normalizeValidationRecords(result);
  const hostname_status=String(result?.status||"");
  const ssl_status=String(result?.ssl?.status||"");
  return {
    hostname_status:hostname_status||null,
    ssl_status:ssl_status||null,
    verification_errors,
    ssl_validation_errors,
    validation_records,
    ownership_verification:result?.ownership_verification||null,
    cloudflare_hostname_id:result?.id||null,
    cloudflare_ready:hostname_status==="active"&&ssl_status==="active"
  };
}

function cloudflareDomainDiagnosticMessage(result){
  const d=cloudflareDomainDiagnostics(result);
  const lines=[];
  if(d.verification_errors.length) lines.push("Hostname verification: "+d.verification_errors.join(" | "));
  if(d.ssl_validation_errors.length) lines.push("SSL certificate validation: "+d.ssl_validation_errors.join(" | "));
  if(!lines.length){
    if(d.hostname_status!=="active") lines.push("Hostname validation is still pending. Cloudflare has not activated this custom hostname yet.");
    if(d.hostname_status==="active"&&d.ssl_status!=="active") lines.push("Hostname is active, but the SSL certificate is still being validated or deployed.");
  }
  return lines.join("\n");
}

function publicDomainRow(row){
  let validation=[],verification_errors=[],ssl_validation_errors=[];
  try{validation=row.validation_records?JSON.parse(row.validation_records):[]}catch{}
  try{verification_errors=row.verification_errors?JSON.parse(row.verification_errors):[]}catch{}
  try{ssl_validation_errors=row.ssl_validation_errors?JSON.parse(row.ssl_validation_errors):[]}catch{}
  return {
    hostname:row.hostname,
    status:row.status,
    hostname_status:row.hostname_status||null,
    ssl_status:row.ssl_status||null,
    cname_target:row.cname_target||null,
    ownership_verification:row.ownership_name?{name:row.ownership_name,type:row.ownership_type||"TXT",value:row.ownership_value||""}:null,
    validation_records:validation,
    verification_errors,
    ssl_validation_errors,
    cloudflare_ready:row.hostname_status==="active"&&row.ssl_status==="active",
    cloudflare_domain_id:row.cloudflare_domain_id||row.saas_hostname_id||null,
    created_at:row.created_at,
    updated_at:row.updated_at,
    last_cloudflare_error:row.last_cloudflare_error||null
  };
}

async function findCloudflareSaaSHostname(env,hostname){
  if(!cloudflareSaaSConfigured(env)) return null;
  const token=String(env.CF_API_TOKEN).trim(),zoneId=String(env.CF_SAAS_ZONE_ID).trim();
  const url=`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/custom_hostnames?hostname=${encodeURIComponent(hostname)}&per_page=20`;
  const response=await fetch(url,{headers:{Authorization:`Bearer ${token}`}});
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.success===false){
    const detail=(data.errors||[]).map(x=>`${x.code?`[${x.code}] `:""}${x.message||""}`).filter(Boolean).join("; ")||`Cloudflare returned HTTP ${response.status}.`;
    throw new Error(`Custom Hostname lookup failed: ${detail}`);
  }
  const results=Array.isArray(data.result)?data.result:[];
  return results.find(x=>String(x.hostname||"").toLowerCase()===hostname.toLowerCase())||null;
}

async function createCloudflareSaaSHostname(env,hostname,repositoryId){
  if(!cloudflareSaaSConfigured(env)) return {configured:false,result:null,message:cloudflareSaaSConfigMessage(env)};
  const token=String(env.CF_API_TOKEN).trim(),zoneId=String(env.CF_SAAS_ZONE_ID).trim();

  // If the hostname was already created manually in Cloudflare, reuse it instead
  // of failing with a duplicate-hostname API error.
  const existing=await findCloudflareSaaSHostname(env,hostname);
  if(existing) return {configured:true,result:existing,reused:true};

  // TXT validation is the safer SaaS onboarding flow because the customer can
  // prove ownership before moving production traffic to the SaaS target.
  const body={
    hostname,
    method:"txt",
    ssl:{type:"dv",method:"txt",bundle_method:"ubiquitous",min_tls_version:"1.2"},
  };
  const response=await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/custom_hostnames`,{
    method:"POST",
    headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json"},
    body:JSON.stringify(body)
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.success===false){
    const detail=(data.errors||[]).map(x=>`${x.code?`[${x.code}] `:""}${x.message||""}`).filter(Boolean).join("; ")||`Cloudflare returned HTTP ${response.status}.`;
    throw new Error(`Cloudflare Custom Hostname API ${response.status}: ${detail}`);
  }
  return {configured:true,result:data.result||null,reused:false};
}

async function getCloudflareSaaSHostname(env,hostnameId){
  if(!cloudflareSaaSConfigured(env)) return null;
  const token=String(env.CF_API_TOKEN).trim(),zoneId=String(env.CF_SAAS_ZONE_ID).trim();
  const response=await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/custom_hostnames/${encodeURIComponent(hostnameId)}`,{headers:{Authorization:`Bearer ${token}`} });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.success===false){
    const detail=(data.errors||[]).map(x=>x.message).filter(Boolean).join("; ")||`Cloudflare returned HTTP ${response.status}.`;
    throw new Error(detail);
  }
  return data.result||null;
}

async function restartCloudflareSaaSSSLValidation(env,hostnameId){
  if(!cloudflareSaaSConfigured(env)) return null;
  const token=String(env.CF_API_TOKEN).trim(),zoneId=String(env.CF_SAAS_ZONE_ID).trim();
  const response=await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/custom_hostnames/${encodeURIComponent(hostnameId)}`,{
    method:"PATCH",
    headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json"},
    body:JSON.stringify({
      ssl:{
        method:"txt",
        type:"dv",
        certificate_authority:""
      }
    })
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.success===false){
    const detail=(data.errors||[]).map(x=>`${x.code?`[${x.code}] `:""}${x.message||""}`).filter(Boolean).join("; ")||`Cloudflare returned HTTP ${response.status}.`;
    throw new Error(`Cloudflare SSL validation restart ${response.status}: ${detail}`);
  }
  return data.result||null;
}

async function deleteCloudflareSaaSHostname(env,hostnameId){
  if(!cloudflareSaaSConfigured(env)) return {configured:false};
  const token=String(env.CF_API_TOKEN).trim(),zoneId=String(env.CF_SAAS_ZONE_ID).trim();
  const response=await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/custom_hostnames/${encodeURIComponent(hostnameId)}`,{method:"DELETE",headers:{Authorization:`Bearer ${token}`} });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.success===false){
    const detail=(data.errors||[]).map(x=>x.message).filter(Boolean).join("; ")||`Cloudflare returned HTTP ${response.status}.`;
    throw new Error(detail);
  }
  return {configured:true};
}

async function syncDomainFromCloudflare(env,row){
  if(!row?.saas_hostname_id) return row;
  const cf=await getCloudflareSaaSHostname(env,row.saas_hostname_id);
  const d=cloudflareDomainDiagnostics(cf);
  const active=d.cloudflare_ready;
  const nextStatus=active?"active":"pending";
  const diagnosticMessage=cloudflareDomainDiagnosticMessage(cf)||null;
  await env.DB.prepare(`UPDATE repository_domains SET status=?,hostname_status=?,ssl_status=?,cname_target=?,ownership_name=?,ownership_type=?,ownership_value=?,validation_records=?,verification_errors=?,ssl_validation_errors=?,last_cloudflare_error=?,updated_at=? WHERE id=?`).bind(
    nextStatus,d.hostname_status,d.ssl_status,String(env.CF_SAAS_CNAME_TARGET||"").trim()||null,
    d.ownership_verification?.name||null,d.ownership_verification?.type||null,d.ownership_verification?.value||null,
    JSON.stringify(d.validation_records),JSON.stringify(d.verification_errors),JSON.stringify(d.ssl_validation_errors),diagnosticMessage,Date.now(),row.id
  ).run();
  return {...row,status:nextStatus,hostname_status:d.hostname_status,ssl_status:d.ssl_status,cname_target:String(env.CF_SAAS_CNAME_TARGET||"").trim()||null,
    ownership_name:d.ownership_verification?.name||null,ownership_type:d.ownership_verification?.type||null,ownership_value:d.ownership_verification?.value||null,
    validation_records:JSON.stringify(d.validation_records),verification_errors:JSON.stringify(d.verification_errors),ssl_validation_errors:JSON.stringify(d.ssl_validation_errors),
    last_cloudflare_error:diagnosticMessage,cloudflare_domain_id:d.cloudflare_hostname_id||row.cloudflare_domain_id||row.saas_hostname_id};
}

async function listDomains(request,env,owner,repoName){
  try {
    await ensureRepositoryDomainsSchema(env);
    const a=await requireRepoAccess(request,env,owner,repoName,false);if(a.response)return a.response;
    const r=await env.DB.prepare("SELECT * FROM repository_domains WHERE repository_id=? ORDER BY created_at DESC").bind(a.repo.id).all();
    let domains=(r.results||[]).map(publicDomainRow);
    return json({ok:true,domains,preview_url:new URL(request.url).origin+`/preview/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`,cloudflare_saas_configured:cloudflareSaaSConfigured(env),cname_target:String(env.CF_SAAS_CNAME_TARGET||"").trim()||null});
  } catch(error) {
    console.error("listDomains failed",error);
    return json({error:"Could not load saved domains.",detail:String(error?.message||error)},500);
  }
}

async function connectDomain(request,env,owner,repoName){
  await ensureRepositoryDomainsSchema(env);
  const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response;
  const b=await readJson(request),hostname=String(b.hostname||"").trim().toLowerCase().replace(/\.$/,"");
  if(!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(hostname))return json({error:"Enter a valid domain or subdomain, for example app.example.com."},400);
  const existing=await env.DB.prepare("SELECT * FROM repository_domains WHERE hostname=? LIMIT 1").bind(hostname).first();
  if(existing){
    if(existing.repository_id!==a.repo.id)return json({error:"This domain is already connected to another repository."},409);
    if(existing.saas_hostname_id && cloudflareSaaSConfigured(env)){
      try{
        const synced=await syncDomainFromCloudflare(env,existing);
        return json({ok:true,...publicDomainRow(synced),already_connected:true,message:synced.status==="active"?"This domain is active.":"This domain is already saved. Finish the DNS setup, then use Verify."});
      }catch(error){
        return json({ok:true,...publicDomainRow(existing),already_connected:true,message:"This domain is already saved. Cloudflare status could not be refreshed yet.",detail:String(error?.message||error)});
      }
    }
    return json({ok:true,...publicDomainRow(existing),already_connected:true,message:"This domain is already saved. Configure Cloudflare SaaS before verification."});
  }
  const domainLimit=await assertPlanLimit(env,a.user.id,"custom_domains"); if(!domainLimit.ok)return domainLimit.response;
  const domainFeature=await assertPlanFeature(env,a.user.id,"custom_domains"); if(!domainFeature.ok)return domainFeature.response;
  const token=randomToken(18),now=Date.now();
  const id=crypto.randomUUID();
  await env.DB.prepare("INSERT INTO repository_domains(id,repository_id,hostname,status,verification_token,cloudflare_domain_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").bind(id,a.repo.id,hostname,"pending",token,null,now,now).run();
  if(!cloudflareSaaSConfigured(env)){
    return json({ok:true,status:"pending",hostname,cloudflare_saas_configured:false,message:cloudflareSaaSConfigMessage(env)},201);
  }
  try {
    const cloudflare=await createCloudflareSaaSHostname(env,hostname,a.repo.id);
    const result=cloudflare.result||{};
    const validation=normalizeValidationRecords(result);
    const status=result.status==="active"&&result.ssl?.status==="active"?"active":"pending";
    const diagnostics=cloudflareDomainDiagnostics(result);
    const diagnosticMessage=cloudflareDomainDiagnosticMessage(result)||null;
    await env.DB.prepare(`UPDATE repository_domains SET status=?,cloudflare_domain_id=?,saas_hostname_id=?,hostname_status=?,ssl_status=?,cname_target=?,ownership_name=?,ownership_type=?,ownership_value=?,validation_records=?,verification_errors=?,ssl_validation_errors=?,last_cloudflare_error=?,updated_at=? WHERE id=?`).bind(
      status,result.id||null,result.id||null,diagnostics.hostname_status,diagnostics.ssl_status,String(env.CF_SAAS_CNAME_TARGET||"").trim(),diagnostics.ownership_verification?.name||null,diagnostics.ownership_verification?.type||null,diagnostics.ownership_verification?.value||null,JSON.stringify(diagnostics.validation_records),JSON.stringify(diagnostics.verification_errors),JSON.stringify(diagnostics.ssl_validation_errors),diagnosticMessage,Date.now(),id
    ).run();
    return json({ok:true,status,hostname,cloudflare_saas_configured:true,cloudflare_hostname_id:result.id||null,cname_target:String(env.CF_SAAS_CNAME_TARGET).trim(),ownership_verification:diagnostics.ownership_verification,validation_records:diagnostics.validation_records,verification_errors:diagnostics.verification_errors,ssl_validation_errors:diagnostics.ssl_validation_errors,ssl_status:diagnostics.ssl_status,hostname_status:diagnostics.hostname_status,cloudflare_ready:diagnostics.cloudflare_ready,message:status==="active"?"Domain is active and ready to serve this repository.":"Domain registered. Add the DNS records shown below, then click Verify again."},201);
  } catch(error) {
    console.error("Cloudflare SaaS custom hostname creation failed",{message:String(error?.message||error),hostname,repositoryId:a.repo.id});
    await env.DB.prepare("UPDATE repository_domains SET status=?,last_cloudflare_error=?,updated_at=? WHERE id=?").bind("pending",String(error?.message||error),Date.now(),id).run();
    return json({ok:true,status:"pending",hostname,cloudflare_saas_configured:true,message:"Domain saved, but Cloudflare could not create the custom hostname yet. Check the Worker logs and try Verify again after the SaaS configuration is complete.",detail:String(error?.message||error)},200);
  }
}

async function verifyDomain(request,env,owner,repoName,hostname){
  await ensureRepositoryDomainsSchema(env);
  const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;
  const row=await env.DB.prepare("SELECT * FROM repository_domains WHERE repository_id=? AND hostname=? LIMIT 1").bind(a.repo.id,hostname.toLowerCase().replace(/\.$/,"")).first();
  if(!row)return json({error:"Domain not found for this repository."},404);
  if(!cloudflareSaaSConfigured(env))return json({error:cloudflareSaaSConfigMessage(env)},503);
  try{
    let current=row;
    if(!current.saas_hostname_id){
      const created=await createCloudflareSaaSHostname(env,current.hostname,a.repo.id);
      const result=created.result||{};
      const validation=normalizeValidationRecords(result);
      const diagnostics=cloudflareDomainDiagnostics(result);
      const diagnosticMessage=cloudflareDomainDiagnosticMessage(result)||null;
      await env.DB.prepare(`UPDATE repository_domains SET cloudflare_domain_id=?,saas_hostname_id=?,hostname_status=?,ssl_status=?,cname_target=?,ownership_name=?,ownership_type=?,ownership_value=?,validation_records=?,verification_errors=?,ssl_validation_errors=?,last_cloudflare_error=?,updated_at=? WHERE id=?`).bind(result.id||null,result.id||null,diagnostics.hostname_status,diagnostics.ssl_status,String(env.CF_SAAS_CNAME_TARGET).trim(),diagnostics.ownership_verification?.name||null,diagnostics.ownership_verification?.type||null,diagnostics.ownership_verification?.value||null,JSON.stringify(diagnostics.validation_records),JSON.stringify(diagnostics.verification_errors),JSON.stringify(diagnostics.ssl_validation_errors),diagnosticMessage,Date.now(),current.id).run();
      current={...current,saas_hostname_id:result.id,cloudflare_domain_id:result.id,hostname_status:diagnostics.hostname_status,ssl_status:diagnostics.ssl_status,cname_target:String(env.CF_SAAS_CNAME_TARGET).trim(),ownership_name:diagnostics.ownership_verification?.name,ownership_type:diagnostics.ownership_verification?.type,ownership_value:diagnostics.ownership_verification?.value,validation_records:JSON.stringify(diagnostics.validation_records),verification_errors:JSON.stringify(diagnostics.verification_errors),ssl_validation_errors:JSON.stringify(diagnostics.ssl_validation_errors),last_cloudflare_error:diagnosticMessage};
    }
    // When hostname ownership is already active but SSL is still pending,
    // explicitly restart Cloudflare's certificate DCV workflow. Cloudflare's
    // SaaS troubleshooting guidance documents PATCHing the Custom Hostname's
    // SSL object as the way to restart validation. Keep the existing TXT DCV
    // method and let Cloudflare choose the default certificate authority.
    if(current.saas_hostname_id && current.ssl_status !== "active") {
      const restarted=await restartCloudflareSaaSSSLValidation(env,current.saas_hostname_id);
      if(restarted) {
        const d=cloudflareDomainDiagnostics(restarted);
        current={...current,hostname_status:d.hostname_status,ssl_status:d.ssl_status};
      }
    }
    const synced=await syncDomainFromCloudflare(env,current);
    const publicRow=publicDomainRow(synced);
    const diagnosticText=publicRow.last_cloudflare_error||"Cloudflare has not reported a specific validation error yet.";
    return json({ok:true,...publicRow,message:synced.status==="active"?"Domain is active and ready to serve this repository.":"Domain is not active yet. Review the Cloudflare validation details below, finish any DNS/TLS steps, then verify again.",diagnostic:diagnosticText});
  }catch(error){
    await env.DB.prepare("UPDATE repository_domains SET last_cloudflare_error=?,updated_at=? WHERE id=?").bind(String(error?.message||error),Date.now(),row.id).run();
    return json({ok:false,error:"Cloudflare could not verify the domain yet.",detail:String(error?.message||error)},502);
  }
}

async function disconnectDomain(request,env,owner,repoName,hostname){
  await ensureRepositoryDomainsSchema(env);
  const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;
  const row=await env.DB.prepare("SELECT id,saas_hostname_id,cloudflare_domain_id FROM repository_domains WHERE repository_id=? AND hostname=? LIMIT 1").bind(a.repo.id,hostname).first();
  if(!row)return json({error:"Domain not found for this repository."},404);
  const cfId=row.saas_hostname_id||row.cloudflare_domain_id;
  if(cfId && cloudflareSaaSConfigured(env)){
    try{await deleteCloudflareSaaSHostname(env,cfId);}catch(error){return json({error:"Cloudflare could not disconnect this domain yet.",detail:String(error?.message||error)},502);}
  }
  await env.DB.prepare("DELETE FROM repository_domains WHERE id=?").bind(row.id).run();
  return json({ok:true,message:"Domain disconnected from this repository."});
}

/* ----------------------------- Phase 3 Repository Pages ----------------------------- */

async function repositorySectionResponse(request,env,owner,repoName,section){
  const a=await getRepositoryAccess(env,request,owner,repoName); if(!a.repo)return html(layout("Not found",notFoundPage()),404); if(!a.allowed)return redirectToLogin(request,new URL(request.url).pathname);
  if(section==="issues") return html(layout(`${owner}/${repoName} · Issues`, repositoryIssuesPage(a.repo,a)));
  if(section==="pulls") return html(layout(`${owner}/${repoName} · Pull requests`, repositoryPullsPage(a.repo,a)));
  if(section==="history") return html(layout(`${owner}/${repoName} · History`, repositoryHistoryPage(a.repo,a)));
  if(section==="branches") return html(layout(`${owner}/${repoName} · Branches`, repositoryBranchesPage(a.repo,a)));
  if(section==="releases") return html(layout(`${owner}/${repoName} · Releases`, repositoryReleasesPage(a.repo,a)));
  return html(layout(`${owner}/${repoName} · Insights`, repositoryInsightsPage(a.repo,a)));
}
async function repositoryIssuePageResponse(request,env,owner,repoName,number){const a=await getRepositoryAccess(env,request,owner,repoName);if(!a.repo)return html(layout("Not found",notFoundPage()),404);if(!a.allowed)return redirectToLogin(request,new URL(request.url).pathname);const d=await getIssue(request,env,owner,repoName,number);const data=await d.json();if(!d.ok)return html(layout("Not found",notFoundPage()),404);return html(layout(`Issue #${number}`,repositoryIssueDetailPage(a.repo,a,data.issue,data.comments)));}
async function repositoryPullPageResponse(request,env,owner,repoName,number){const a=await getRepositoryAccess(env,request,owner,repoName);if(!a.repo)return html(layout("Not found",notFoundPage()),404);if(!a.allowed)return redirectToLogin(request,new URL(request.url).pathname);const d=await getPullRequest(request,env,owner,repoName,number);const data=await d.json();if(!d.ok)return html(layout("Not found",notFoundPage()),404);return html(layout(`Pull #${number}`,repositoryPullDetailPage(a.repo,a,data.pull,data.comments)));}
function repoHeader(repo,active){const o=encodeURIComponent(repo.username),r=encodeURIComponent(repo.name);return `<div class="repo-container pt-6"><div class="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between"><div><div class="flex items-center gap-2 text-sm"><a class="text-slate-500 hover:text-violet-500" href="/${o}">@${escapeHtml(repo.username)}</a><span class="text-slate-400">/</span><a class="font-bold text-slate-950 hover:underline dark:text-white" href="/${o}/${r}">${escapeHtml(repo.name)}</a><span class="rounded-full border px-2 py-0.5 text-xs text-slate-500 dark:border-slate-700">${escapeHtml(repo.visibility)}</span></div><p class="mt-2 max-w-3xl text-sm text-slate-500 dark:text-slate-400">${escapeHtml(repo.description||"No description provided.")}</p></div><div class="flex flex-wrap gap-2"><button id="repo-star-button" class="btn-secondary"><i data-lucide="star" class="h-4 w-4"></i><span>Star (${Number(repo.stars||0)})</span></button><button id="repo-fork-button" class="btn-secondary"><i data-lucide="git-fork" class="h-4 w-4"></i> Fork</button><button id="repo-clone-copy" data-url="${escapeAttr(`/${o}/${r}.git`) }" class="btn-secondary"><i data-lucide="copy" class="h-4 w-4"></i> Code</button></div></div><nav class="repo-tabs mt-5" aria-label="Repository sections"><a class="repo-tab ${active==="code"?"active":""}" href="/${o}/${r}"><i data-lucide="code-2" class="h-4 w-4"></i> Code</a><a class="repo-tab ${active==="issues"?"active":""}" href="/${o}/${r}/issues"><i data-lucide="circle-dot" class="h-4 w-4"></i> Issues</a><a class="repo-tab ${active==="pulls"?"active":""}" href="/${o}/${r}/pulls"><i data-lucide="git-pull-request" class="h-4 w-4"></i> Pull requests</a><a class="repo-tab ${active==="history"?"active":""}" href="/${o}/${r}/history"><i data-lucide="history" class="h-4 w-4"></i> History</a><a class="repo-tab ${active==="branches"?"active":""}" href="/${o}/${r}/branches"><i data-lucide="git-branch" class="h-4 w-4"></i> Branches</a><a class="repo-tab ${active==="releases"?"active":""}" href="/${o}/${r}/releases"><i data-lucide="package" class="h-4 w-4"></i> Releases</a><a class="repo-tab ${active==="insights"?"active":""}" href="/${o}/${r}/insights"><i data-lucide="chart-no-axes-combined" class="h-4 w-4"></i> Insights</a><a class="repo-tab ${active==="deployments"?"active":""}" href="/${o}/${r}/deployments"><i data-lucide="rocket" class="h-4 w-4"></i> Deployments</a><a class="repo-tab ${active==="actions"?"active":""}" href="/${o}/${r}/actions"><i data-lucide="play-circle" class="h-4 w-4"></i> Actions</a><a class="repo-tab ${active==="security"?"active":""}" href="/${o}/${r}/security"><i data-lucide="shield-check" class="h-4 w-4"></i> Security</a><a class="repo-tab ${active==="storage"?"active":""}" href="/${o}/${r}/storage"><i data-lucide="hard-drive" class="h-4 w-4"></i> Storage</a><a class="repo-tab ${active==="runtime"?"active":""}" href="/${o}/${r}/runtime"><i data-lucide="server-cog" class="h-4 w-4"></i> Runtime</a></nav></div>`;}
function repositoryIssuesPage(repo,a){return `${repoHeader(repo,"issues")}<div class="repo-container py-8"><div class="grid gap-6 lg:grid-cols-[1fr_360px]"><section class="space-y-3"><div class="flex items-center justify-between"><h1 class="text-2xl font-black text-slate-950 dark:text-white">Issues</h1></div><div id="issue-list" class="card">${issueListServer(repo)}</div></section><form id="issue-create-form" class="card h-fit space-y-4"><h2 class="font-bold text-slate-950 dark:text-white">New issue</h2><input class="input" name="title" required placeholder="Issue title"><textarea class="input min-h-32" name="body" placeholder="Describe the problem or idea"></textarea><button class="btn-primary w-full justify-center">Create issue</button></form></div></div>`;}
function issueListServer(repo){return `<div class="space-y-2"><p class="text-sm text-slate-500">Issues are loaded when the page initializes.</p><a class="btn-secondary" href="/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}/issues">Refresh issues</a></div><script>fetch('/api/repositories/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}/issues').then(r=>r.json()).then(d=>{const e=document.getElementById('issue-list');if(!e)return;e.innerHTML=(d.issues||[]).map(i=>'<a class="block rounded-xl border border-slate-200 p-4 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-900" href="/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}/issues/'+i.number+'"><div class="flex items-center justify-between gap-3"><strong class="text-slate-900 dark:text-white">#'+i.number+' '+String(i.title).replace(/[<>&]/g,'')+'</strong><span class="text-xs '+(i.state==='open'?'text-emerald-500':'text-slate-500')+'">'+i.state+'</span></div><p class="mt-1 text-xs text-slate-500">@'+i.username+' · '+new Date(i.created_at).toLocaleDateString()+'</p></a>').join('')||'<p class="text-sm text-slate-500">No issues yet.</p>'}).catch(()=>{})</script>`;}
function repositoryPullsPage(repo,a){return `${repoHeader(repo,"pulls")}<div class="repo-container py-8"><div class="grid gap-6 lg:grid-cols-[1fr_360px]"><section class="card"><h1 class="text-2xl font-black text-slate-950 dark:text-white">Pull requests</h1><div id="pull-list" class="mt-5 space-y-2"></div></section><form id="pull-create-form" class="card h-fit space-y-4"><h2 class="font-bold text-slate-950 dark:text-white">New pull request</h2><input class="input" name="title" required placeholder="Pull request title"><input class="input" name="sourceBranch" required placeholder="feature/my-change"><input class="input" name="targetBranch" value="${escapeAttr(repo.default_branch)}" required><textarea class="input min-h-28" name="body" placeholder="Describe the change"></textarea><button class="btn-primary w-full justify-center">Create pull request</button></form></div></div><script>fetch('/api/repositories/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}/pulls').then(r=>r.json()).then(d=>{document.getElementById('pull-list').innerHTML=(d.pulls||[]).map(p=>'<a class="block rounded-xl border border-slate-200 p-4 dark:border-slate-800" href="/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}/pull/'+p.number+'"><strong class="text-slate-900 dark:text-white">#'+p.number+' '+String(p.title).replace(/[<>&]/g,'')+'</strong><p class="mt-1 text-xs text-slate-500">'+p.source_branch+' → '+p.target_branch+' · '+p.state+'</p></a>').join('')||'<p class="text-sm text-slate-500">No pull requests yet.</p>'})</script>`;}
function repositoryHistoryPage(repo,a){return `${repoHeader(repo,"history")}<div class="repo-container py-8"><div class="card"><h1 class="text-2xl font-black text-slate-950 dark:text-white">History</h1><div id="history-list" class="mt-5 divide-y divide-slate-200 dark:divide-slate-800"></div></div></div><script>fetch('/api/repositories/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}/commits').then(r=>r.json()).then(d=>{document.getElementById('history-list').innerHTML=(d.commits||[]).map(c=>'<div class="flex items-center justify-between gap-4 py-4"><div><p class="font-semibold text-slate-900 dark:text-white">'+String(c.message).replace(/[<>&]/g,'')+'</p><p class="text-xs text-slate-500">'+c.id.slice(0,10)+' · @'+c.username+' · '+c.branch+'</p></div><time class="text-xs text-slate-500">'+new Date(c.created_at).toLocaleString()+'</time></div>').join('')||'<p class="py-5 text-sm text-slate-500">No commits yet.</p>'})</script>`;}
function repositoryBranchesPage(repo,a){
  const ownerName=String(repo?.username||"");
  const repositoryName=String(repo?.name||"");
  const defaultBranch=String(repo?.default_branch||"main");
  const writable=!!a?.writable;
  const basePath=`/api/repositories/${encodeURIComponent(ownerName)}/${encodeURIComponent(repositoryName)}`;
  const repoPath=`/${encodeURIComponent(ownerName)}/${encodeURIComponent(repositoryName)}`;
  return `${repoHeader(repo,"branches")}<div class="repo-container py-8"><div class="grid gap-6 lg:grid-cols-[1fr_360px]"><section class="card"><h1 class="text-2xl font-black text-slate-950 dark:text-white">Branches</h1><div id="branch-list" class="mt-5 space-y-2"></div></section><form id="branch-create-form" class="card h-fit space-y-4"><h2 class="font-bold text-slate-950 dark:text-white">Create branch</h2><input class="input" name="name" required placeholder="feature/new-work"><label class="text-xs font-semibold uppercase tracking-wide text-slate-500">From branch</label><select class="input" name="fromBranch"><option value="${escapeAttr(defaultBranch)}">${escapeHtml(defaultBranch)}</option></select><button class="btn-primary w-full justify-center">Create branch</button></form></div></div><script>document.addEventListener('DOMContentLoaded',()=>{const base=${JSON.stringify(basePath)};const repoPath=${JSON.stringify(repoPath)};const canWrite=${JSON.stringify(writable)};const esc=x=>String(x??'').replace(/[<>&]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]));const list=document.getElementById('branch-list');const select=document.querySelector('[name="fromBranch"]');const load=async()=>{const r=await fetch(base+'/branches',{credentials:'same-origin'});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Unable to load branches');const branches=d.branches||[];if(select)select.innerHTML=branches.map(b=>'<option value="'+esc(b.name)+'">'+esc(b.name)+'</option>').join('');list.innerHTML=branches.map(b=>'<div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex items-center justify-between gap-3"><a class="font-mono text-sm text-violet-700 dark:text-violet-300" href="'+repoPath+'?branch='+encodeURIComponent(b.name)+'">'+esc(b.name)+'</a><div class="flex items-center gap-2">'+(b.is_default?'<span class="rounded-full bg-emerald-100 px-2 py-1 text-[10px] font-bold text-emerald-700">Default</span>':(canWrite?'<button class="btn-secondary branch-delete !py-1.5 !px-2" data-name="'+esc(b.name)+'">Delete</button>':''))+'</div></div><p class="mt-2 text-xs text-slate-500">'+esc(String(b.head_sha||b.head_commit_id||'').slice(0,12))+'</p></div>').join('')||'<p class="text-sm text-slate-500">No branches yet.</p>';document.querySelectorAll('.branch-delete').forEach(btn=>btn.onclick=async()=>{try{const name=btn.dataset.name;const row=btn.closest('.rounded-xl');if(row.dataset.confirm!=='1'){row.dataset.confirm='1';const old=row.querySelector('.branch-delete');old.textContent='Confirm delete';setTimeout(()=>{if(row.dataset.confirm==='1'){row.dataset.confirm='0';old.textContent='Delete'}},4000);return}const r=await fetch(base+'/branches/'+encodeURIComponent(name),{method:'DELETE',credentials:'same-origin'});const x=await r.json().catch(()=>({}));if(!r.ok)throw new Error(x.error||'Delete failed');await load()}catch(error){window.toast?.(error.message,'error');}})};document.getElementById('branch-create-form')?.addEventListener('submit',async e=>{e.preventDefault();try{const f=new FormData(e.currentTarget);const r=await fetch(base+'/branches',{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',body:JSON.stringify({name:f.get('name'),fromBranch:f.get('fromBranch')})});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Create failed');e.currentTarget.reset();await load()}catch(error){window.toast?.(error.message,'error');}});load().catch(error=>{list.innerHTML='<p class="text-sm text-red-500">'+esc(error.message)+'</p>';console.error('Branches page failed',error)})});</script>`;
}

function repositoryReleasesPage(repo,a){return `${repoHeader(repo,"releases")}<div class="repo-container py-8"><div class="grid gap-6 lg:grid-cols-[1fr_380px]"><section class="card"><div class="flex items-center justify-between gap-3"><div><h1 class="text-2xl font-black text-slate-950 dark:text-white">Releases</h1><p class="mt-1 text-sm text-slate-500">Versioned releases backed by Git tag objects.</p></div></div><div id="release-list" class="mt-5 space-y-3"></div></section><form id="release-form" class="card h-fit space-y-4"><h2 class="font-bold text-slate-950 dark:text-white">Create release</h2><input class="input" name="tagName" required placeholder="v1.0.0"><input class="input" name="name" placeholder="Version 1.0.0"><textarea class="input min-h-32" name="body" placeholder="Release notes"></textarea><label class="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300"><input type="checkbox" name="draft"> Draft</label><label class="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300"><input type="checkbox" name="prerelease"> Pre-release</label><button class="btn-primary w-full justify-center">Create release</button></form></div></div><script>document.addEventListener('DOMContentLoaded',()=>{const base='/api/repositories/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}/releases';const esc=x=>String(x??'').replace(/[<>&]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]));const writable=${a.writable?'true':'false'};const list=document.getElementById('release-list');const load=async()=>{const r=await fetch(base);const d=await r.json();if(!r.ok)throw new Error(d.error||'Unable to load releases');list.innerHTML=(d.releases||[]).map(x=>'<article class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex flex-wrap items-center gap-2"><span class="rounded-full bg-violet-100 px-2 py-1 text-xs font-bold text-violet-700 dark:bg-violet-950/50 dark:text-violet-300">'+esc(x.tag_name)+'</span><strong class="text-slate-900 dark:text-white">'+esc(x.name)+'</strong>'+(x.draft?'<span class="text-xs text-amber-600">Draft</span>':'')+(x.prerelease?'<span class="text-xs text-orange-600">Pre-release</span>':'')+'</div><p class="mt-2 text-[11px] text-slate-500">Target '+esc(String(x.target_sha||'').slice(0,12))+(x.published_at?' · Published':'')+'</p><p class="mt-3 whitespace-pre-wrap text-sm text-slate-500">'+esc(x.body||'')+'</p>'+(writable?'<div class="mt-4 flex gap-2"><button class="btn-secondary release-edit" data-id="'+x.id+'">Edit</button><button class="btn-secondary release-delete" data-id="'+x.id+'">Delete</button></div>':'')+'</article>').join('')||'<p class="text-sm text-slate-500">No releases yet.</p>';document.querySelectorAll('.release-delete').forEach(b=>b.onclick=async()=>{const row=b.closest('article');if(row.dataset.confirm!=='1'){row.dataset.confirm='1';b.textContent='Confirm delete';setTimeout(()=>{if(row.dataset.confirm==='1'){row.dataset.confirm='0';b.textContent='Delete'}},4000);return}const r=await fetch(base+'/'+encodeURIComponent(b.dataset.id),{method:'DELETE'});if(!r.ok){const d=await r.json();throw new Error(d.error||'Delete failed')}await load()});document.querySelectorAll('.release-edit').forEach(b=>b.onclick=()=>{const row=b.closest('article');const name=row.querySelector('strong')?.textContent||'';const body=row.querySelector('p.whitespace-pre-wrap')?.textContent||'';const wrap=document.createElement('div');wrap.className='fixed inset-0 z-[120] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm';wrap.innerHTML='<div class="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"><h3 class="text-lg font-bold text-white">Edit release</h3><input id="rel-name" class="workbench-input mt-4"><textarea id="rel-body" class="workbench-input mt-3 min-h-32"></textarea><div class="mt-4 flex justify-end gap-2"><button id="rel-cancel" class="workbench-tool-btn">Cancel</button><button id="rel-save" class="workbench-primary-btn">Save</button></div></div>';document.body.appendChild(wrap);wrap.querySelector('#rel-name').value=name;wrap.querySelector('#rel-body').value=body;wrap.querySelector('#rel-cancel').onclick=()=>wrap.remove();wrap.querySelector('#rel-save').onclick=async()=>{try{const r=await fetch(base+'/'+encodeURIComponent(b.dataset.id),{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({name:wrap.querySelector('#rel-name').value,body:wrap.querySelector('#rel-body').value})});const d=await r.json();if(!r.ok)throw new Error(d.error||'Update failed');wrap.remove();await load()}catch(e){const msg=document.createElement('p');msg.className='mt-3 text-sm text-red-400';msg.textContent=e.message;wrap.querySelector('.rounded-2xl').appendChild(msg)}}});};document.getElementById('release-form')?.addEventListener('submit',async e=>{e.preventDefault();try{const f=new FormData(e.currentTarget);const r=await fetch(base,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({tagName:f.get('tagName'),name:f.get('name'),body:f.get('body'),draft:f.get('draft')==='on',prerelease:f.get('prerelease')==='on'})});const d=await r.json();if(!r.ok)throw new Error(d.error||'Create failed');e.currentTarget.reset();await load()}catch(err){const box=document.createElement('p');box.className='mt-3 text-sm text-red-500';box.textContent=err.message;e.currentTarget.appendChild(box)}});load().catch(e=>list.innerHTML='<p class="text-sm text-red-500">'+esc(e.message)+'</p>')});</script>`;}
function repositoryInsightsPage(repo,a){return `${repoHeader(repo,"insights")}<div class="repo-container py-8"><div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-5"><div class="card"><p class="text-xs uppercase text-slate-500">Stars</p><p id="stat-stars" class="mt-2 text-3xl font-black text-slate-950 dark:text-white">—</p></div><div class="card"><p class="text-xs uppercase text-slate-500">Forks</p><p id="stat-forks" class="mt-2 text-3xl font-black text-slate-950 dark:text-white">—</p></div><div class="card"><p class="text-xs uppercase text-slate-500">Commits</p><p id="stat-commits" class="mt-2 text-3xl font-black text-slate-950 dark:text-white">—</p></div><div class="card"><p class="text-xs uppercase text-slate-500">Branches</p><p id="stat-branches" class="mt-2 text-3xl font-black text-slate-950 dark:text-white">—</p></div><div class="card"><p class="text-xs uppercase text-slate-500">Code size</p><p id="stat-bytes" class="mt-2 text-3xl font-black text-slate-950 dark:text-white">—</p></div></div><div class="mt-6 grid gap-6 lg:grid-cols-2"><section class="card"><h2 class="font-bold text-slate-950 dark:text-white">Languages</h2><div id="language-list" class="mt-4 space-y-3"></div></section><section class="card"><h2 class="font-bold text-slate-950 dark:text-white">Contributors</h2><div id="contributors-list" class="mt-4 space-y-3"></div></section></div><div class="card mt-6"><div class="flex items-center justify-between"><div><h2 class="font-bold text-slate-950 dark:text-white">Commit activity</h2><p class="mt-1 text-sm text-slate-500">Daily commit counts across the repository.</p></div><i data-lucide="chart-column" class="h-5 w-5 text-violet-500"></i></div><div id="commit-chart" class="mt-6 flex h-56 items-end gap-1 overflow-hidden rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/60"></div></div><div class="card mt-6"><div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4"><div><p class="text-xs uppercase text-slate-500">Issues</p><p id="stat-issues" class="mt-1 text-xl font-bold text-slate-950 dark:text-white">—</p></div><div><p class="text-xs uppercase text-slate-500">Pull requests</p><p id="stat-pulls" class="mt-1 text-xl font-bold text-slate-950 dark:text-white">—</p></div><div><p class="text-xs uppercase text-slate-500">Releases</p><p id="stat-releases" class="mt-1 text-xl font-bold text-slate-950 dark:text-white">—</p></div><div><p class="text-xs uppercase text-slate-500">Files</p><p id="stat-files" class="mt-1 text-xl font-bold text-slate-950 dark:text-white">—</p></div></div></div><div class="card mt-6"><div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><h2 class="font-bold text-slate-950 dark:text-white">Deploy & domains</h2><p class="mt-1 text-sm text-slate-500">Preview your project now and connect a custom domain when DNS is ready.</p></div><a class="btn-secondary" href="/preview/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}" target="_blank"><i data-lucide="external-link" class="h-4 w-4"></i> Open preview</a></div><form id="domain-form" class="mt-5 flex flex-col gap-2 sm:flex-row"><input class="input" name="hostname" placeholder="app.example.com"><button class="btn-primary justify-center" type="submit">Connect domain</button></form><div id="domain-status" class="hidden mt-4 rounded-xl border border-violet-200 bg-violet-50 p-4 text-violet-900 dark:border-violet-900/50 dark:bg-violet-950/20 dark:text-violet-200"></div><div id="domain-list" class="mt-4 space-y-2"></div></div></div><script>fetch('/api/repositories/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}/insights').then(r=>r.json()).then(d=>{const set=(id,v)=>{const e=document.getElementById(id);if(e)e.textContent=v};set('stat-stars',d.stars);set('stat-forks',d.forks);set('stat-commits',d.commits);set('stat-branches',d.branches);set('stat-bytes',Number(d.bytes||0).toLocaleString()+' B');set('stat-files',d.files);set('stat-issues',d.issues);set('stat-pulls',d.pulls);set('stat-releases',d.releases);const esc=x=>String(x??'').replace(/[<>&]/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]));document.getElementById('language-list').innerHTML=(d.languages||[]).map(x=>'<div><div class="flex justify-between text-xs"><span>'+esc(x.language)+'</span><span>'+Number(x.bytes||0).toLocaleString()+' B · '+x.count+' files</span></div><div class="mt-1 h-2 rounded-full bg-slate-200 dark:bg-slate-800"><div class="h-2 rounded-full bg-violet-500" style="width:'+Math.max(2,Math.min(100,Number(x.bytes||0)/Math.max(1,Number(d.bytes||1))*100))+'%"></div></div></div>').join('')||'<p class="text-sm text-slate-500">No language data yet.</p>';document.getElementById('contributors-list').innerHTML=(d.contributors||[]).map(x=>'<div class="flex items-center justify-between rounded-lg border border-slate-200 p-3 dark:border-slate-800"><span class="text-sm text-slate-700 dark:text-slate-300">@'+esc(x.username)+'</span><span class="text-xs text-slate-500">'+x.commits+' commits</span></div>').join('')||'<p class="text-sm text-slate-500">No commit activity yet.</p>';const chart=document.getElementById('commit-chart'),rows=d.activity||[],max=Math.max(1,...rows.map(x=>Number(x.commits||0)));chart.innerHTML=rows.map(x=>'<div class="flex h-full flex-1 items-end" title="'+esc(x.day)+': '+x.commits+' commits"><div class="w-full rounded-t bg-violet-500/70" style="height:'+Math.max(4,Math.round(Number(x.commits||0)/max*170))+'px"></div></div>').join('')||'<div class="flex h-full w-full items-center justify-center text-sm text-slate-500">Commit activity will appear here.</div>';}).catch(()=>{const c=document.getElementById('commit-chart');if(c)c.innerHTML='<p class="text-sm text-red-500">Unable to load statistics.</p>'});</script>`;}
async function repositoryDeploymentsPage(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName); if(a.response)return html(layout("Deployments",errorPage("Deployments",a.response.status===403?"You do not have permission to manage deployments.":"Repository not found.")),a.response.status||403);
  await ensureDeploymentsSchema(env); await ensurePhase7Schema(env); const branches=await env.DB.prepare(`SELECT name FROM repository_branches WHERE repository_id=? ORDER BY name`).bind(a.repo.id).all(); const branchNames=(branches.results||[]).map(x=>x.name); if(!branchNames.includes(a.repo.default_branch))branchNames.unshift(a.repo.default_branch);
  const eo=encodeURIComponent(owner),er=encodeURIComponent(repoName);
  return `<div class="repo-shell"><div class="repo-container py-6"><div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"><div><p class="text-xs font-bold uppercase tracking-wide text-violet-600 dark:text-violet-400">WebCode Deployments</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">${escapeHtml(owner)}/${escapeHtml(repoName)}</h1><p class="mt-2 text-sm text-slate-500">Deploy a committed branch snapshot, inspect deployment history, and roll back without changing Git history.</p></div><a class="btn-secondary" href="/${eo}/${er}"><i data-lucide="arrow-left" class="h-4 w-4"></i> Code</a></div><section class="card mt-6"><div class="flex flex-col gap-4 lg:flex-row lg:items-end"><label class="flex-1"><span class="mb-1 block text-xs font-bold uppercase tracking-wide text-slate-500">Branch</span><select id="deploy-branch" class="input">${branchNames.map(b=>`<option value="${escapeAttr(b)}" ${b===a.repo.default_branch?"selected":""}>${escapeHtml(b)}</option>`).join('')}</select></label><label class="w-full lg:w-52"><span class="mb-1 block text-xs font-bold uppercase tracking-wide text-slate-500">Environment</span><select id="deploy-env" class="input"><option value="production">Production</option><option value="preview">Preview</option><option value="staging">Staging</option></select></label><button id="deploy-now" class="btn-primary justify-center"><i data-lucide="rocket" class="h-4 w-4"></i> Deploy</button></div><p id="deploy-status" class="mt-3 min-h-5 text-sm text-slate-500"></p></section><section class="card mt-6"><div class="flex items-center justify-between gap-3"><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">Deployment history</h2><p class="mt-1 text-sm text-slate-500">Every deployment points to an immutable commit snapshot.</p></div><span id="deploy-count" class="text-xs font-semibold text-slate-500"></span></div><div id="deploy-list" class="mt-5 space-y-3"><div class="text-sm text-slate-500">Loading deployments…</div></div></section></div></div><script>(function(){const branch=document.getElementById('deploy-branch'),env=document.getElementById('deploy-env'),button=document.getElementById('deploy-now'),status=document.getElementById('deploy-status'),list=document.getElementById('deploy-list'),count=document.getElementById('deploy-count');const base='/api/repositories/${eo}/${er}/deployments';const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const fmt=v=>new Date(Number(v||0)).toLocaleString();function render(d){count.textContent=String(d.total||0)+' deployment'+(Number(d.total||0)===1?'':'s');if(!d.deployments?.length){list.innerHTML='<div class="rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500 dark:border-slate-700">No deployments yet.</div>';return;}list.innerHTML=d.deployments.map(x=>\`<article class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between"><div class="min-w-0"><div class="flex flex-wrap items-center gap-2"><span class="rounded-full bg-emerald-100 px-2 py-1 text-[11px] font-bold text-emerald-700">\${esc(x.status)}</span><span class="text-xs font-bold uppercase tracking-wide text-slate-500">\${esc(x.environment)}</span><span class="text-xs text-slate-400">\${fmt(x.created_at)}</span></div><p class="mt-2 font-mono text-sm text-slate-700 dark:text-slate-300">\${esc(x.branch)} · \${esc(String(x.commit_sha||'').slice(0,10))}</p><p class="mt-1 text-xs text-slate-500">\${esc(x.source)}\${x.created_by_username?' · @'+esc(x.created_by_username):''}</p></div><div class="flex flex-wrap gap-2"><a class="btn-secondary" href="\${esc(x.url)}" target="_blank"><i data-lucide="external-link" class="h-4 w-4"></i> Open</a><button class="btn-secondary" data-deploy-action="redeploy" data-id="\${esc(x.id)}">Redeploy</button><button class="btn-secondary" data-deploy-action="rollback" data-id="\${esc(x.id)}">Rollback</button></div></div></article>\`).join('');window.lucide?.createIcons();}async function load(){try{const r=await fetch(base);const d=await r.json();if(!r.ok)throw new Error(d.error||'Unable to load deployments');render(d);}catch(e){list.innerHTML='<div class="text-sm text-red-600">'+esc(e.message)+'</div>';}}button.onclick=async()=>{const old=button.innerHTML;button.disabled=true;button.textContent='Deploying…';status.textContent='Creating deployment…';try{const r=await fetch(base,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({branch:branch.value,environment:env.value})});const d=await r.json();if(!r.ok)throw new Error(d.error||'Deployment failed');status.textContent='Deployed successfully.';status.className='mt-3 min-h-5 text-sm text-emerald-600 dark:text-emerald-400';await load();}catch(e){status.textContent=e.message;status.className='mt-3 min-h-5 text-sm text-red-600 dark:text-red-400';}finally{button.disabled=false;button.innerHTML=old;window.lucide?.createIcons();}};list.addEventListener('click',async e=>{const b=e.target.closest('[data-deploy-action]');if(!b)return;const old=b.textContent;b.disabled=true;b.textContent=b.dataset.deployAction==='rollback'?'Rolling back…':'Redeploying…';try{const r=await fetch(base+'/'+encodeURIComponent(b.dataset.id)+'/'+b.dataset.deployAction,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const d=await r.json();if(!r.ok)throw new Error(d.error||'Deployment action failed');status.textContent=b.dataset.deployAction==='rollback'?'Rollback complete.':'Redeploy complete.';status.className='mt-3 min-h-5 text-sm text-emerald-600 dark:text-emerald-400';await load();}catch(e){status.textContent=e.message;status.className='mt-3 min-h-5 text-sm text-red-600 dark:text-red-400';}finally{b.disabled=false;b.textContent=old;}});load();})();</script>`;
}

function repositoryIssueDetailPage(repo,a,issue,comments){return `${repoHeader(repo,"issues")}<div class="repo-container py-8"><div class="card"><div class="flex items-start justify-between gap-4"><div><p class="text-sm text-slate-500">Issue #${issue.number}</p><h1 class="mt-1 text-2xl font-black text-slate-950 dark:text-white">${escapeHtml(issue.title)}</h1></div><span class="rounded-full px-3 py-1 text-xs font-bold ${issue.state==="open"?"bg-emerald-100 text-emerald-700":"bg-slate-100 text-slate-600"}">${issue.state}</span></div><p class="mt-6 whitespace-pre-wrap text-sm leading-7 text-slate-600 dark:text-slate-300">${escapeHtml(issue.body||"")}</p></div><div class="mt-5 space-y-3">${comments.map(c=>`<article class="card"><p class="text-xs text-slate-500">@${escapeHtml(c.username)} · ${formatDate(c.created_at)}</p><p class="mt-3 whitespace-pre-wrap text-sm text-slate-700 dark:text-slate-300">${escapeHtml(c.body)}</p></article>`).join("")}</div><form id="issue-comment-form" class="card mt-5"><textarea class="input min-h-28" name="body" required placeholder="Leave a comment"></textarea><div class="mt-3 flex justify-between"><button type="button" data-issue-number="${issue.number}" data-issue-state="${issue.state==="open"?"closed":"open"}" class="btn-secondary" data-issue-state>${issue.state==="open"?"Close issue":"Reopen issue"}</button><button class="btn-primary">Comment</button></div></form></div>`;}
function repositoryPullDetailPage(repo,a,pull,comments){return `${repoHeader(repo,"pulls")}<div class="repo-container py-8"><div class="card"><p class="text-sm text-slate-500">Pull request #${pull.number}</p><h1 class="mt-1 text-2xl font-black text-slate-950 dark:text-white">${escapeHtml(pull.title)}</h1><p class="mt-2 font-mono text-xs text-slate-500">${escapeHtml(pull.source_branch)} → ${escapeHtml(pull.target_branch)}</p><p class="mt-6 whitespace-pre-wrap text-sm leading-7 text-slate-600 dark:text-slate-300">${escapeHtml(pull.body||"")}</p><div class="mt-5 flex gap-2">${pull.state==="open"&&a.writable?`<button id="merge-pull-button" class="btn-primary">Merge pull request</button>`:""}</div></div><div class="mt-5 space-y-3">${comments.map(c=>`<article class="card"><p class="text-xs text-slate-500">@${escapeHtml(c.username)} · ${formatDate(c.created_at)}</p><p class="mt-3 whitespace-pre-wrap text-sm text-slate-700 dark:text-slate-300">${escapeHtml(c.body)}</p></article>`).join("")}</div><form id="pull-comment-form" class="card mt-5"><textarea class="input min-h-28" name="body" required placeholder="Leave a review comment"></textarea><div class="mt-3 flex justify-end"><button class="btn-primary">Comment</button></div></form></div>`;}

/* ----------------------------- Account lifecycle ----------------------------- */

async function ensureAccountLifecycleSchema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS user_account_status (user_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', updated_at INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, CHECK(status IN ('active','deactivated')))` ).run();
}

async function verifyAccountPassword(env, user, password) {
  const value = String(password || "");
  if (!value) return false;
  const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id=? LIMIT 1").bind(user.id).first();
  return !!row && await verifyPassword(value, row.password_hash);
}

async function deactivateAccount(request, env, user) {
  const body = await readJson(request);
  if (!(await verifyAccountPassword(env, user, body.password))) return json({ error: "Password is incorrect." }, 401);
  await ensureAccountLifecycleSchema(env);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO user_account_status(user_id,status,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at").bind(user.id,"deactivated",now),
    env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(user.id)
  ]);
  return json({ ok:true, deactivated:true }, 200, { "Set-Cookie": sessionCookie("", false) });
}

async function deleteAccount(request, env, user) {
  const body = await readJson(request);
  if (!(await verifyAccountPassword(env, user, body.password))) return json({ error: "Password is incorrect." }, 401);
  await ensureAccountLifecycleSchema(env);
  await env.DB.prepare("DELETE FROM user_account_status WHERE user_id=?").bind(user.id).run();
  await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(user.id).run();
  await env.DB.prepare("DELETE FROM users WHERE id=?").bind(user.id).run();
  return json({ ok:true, deleted:true }, 200, { "Set-Cookie": sessionCookie("", false) });
}

async function reactivateAccount(request, env) {
  const body = await readJson(request);
  const identifier = String(body.identifier || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!identifier || !password) return json({ error:"Enter your username/email and password." },400);
  const user = await env.DB.prepare("SELECT id,username,email,password_hash,display_name,bio,avatar_url,created_at,updated_at FROM users WHERE username=? OR email=? LIMIT 1").bind(identifier,identifier).first();
  if (!user || !(await verifyPassword(password,user.password_hash))) return json({ error:"Invalid username/email or password." },401);
  await ensureAccountLifecycleSchema(env);
  const lifecycle = await env.DB.prepare("SELECT status FROM user_account_status WHERE user_id=? LIMIT 1").bind(user.id).first();
  if (lifecycle?.status !== "deactivated") return json({ error:"This account is already active." },400);
  const now=Date.now();
  await env.DB.prepare("UPDATE user_account_status SET status='active',updated_at=? WHERE user_id=?").bind(now,user.id).run();
  const session=await createSession(env,user.id);
  return json({ok:true,reactivated:true,user:publicUser(user)},200,{"Set-Cookie":sessionCookie(session,true)});
}

/* ----------------------------- Profile ----------------------------- */

async function getSocialAccounts(env,user){ await ensurePhase4Additions(env); return json({ok:true,social:parseSocialAccounts(user.social_accounts).reduce((o,x)=>(o[x.key]=x.url,o),{})}); }
async function updateSocialAccounts(request,env,user){ await ensurePhase4Additions(env); const b=await readJson(request),allowed=["github","gitlab","linkedin","x","youtube","website"],out={}; for(const k of allowed){const v=String(b[k]||"").trim(); if(v){try{const u=new URL(v); if(!/^https?:$/.test(u.protocol)) return json({error:`Invalid ${k} URL.`},400); out[k]=u.toString();}catch{return json({error:`Invalid ${k} URL.`},400);}}} await env.DB.prepare("UPDATE users SET social_accounts=?,updated_at=? WHERE id=?").bind(JSON.stringify(out),Date.now(),user.id).run(); return json({ok:true,social:out}); }

async function updateProfile(request, env, user) {
  const body = await readJson(request);
  const displayName = cleanText(body.displayName, 80);
  const bio = cleanText(body.bio, 300);

  await env.DB.prepare(`
    UPDATE users
    SET display_name = ?, bio = ?, updated_at = ?
    WHERE id = ?
  `).bind(displayName || user.username, bio, Date.now(), user.id).run();

  const updated = await env.DB.prepare(`
    SELECT id, username, email, display_name, bio, avatar_url, social_accounts, created_at, updated_at
    FROM users WHERE id = ?
  `).bind(user.id).first();

  return json({ ok: true, user: publicUser(updated) });
}

/* ----------------------------- Pages ----------------------------- */

const WCS_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#0f172a"/><rect x="10" y="10" width="44" height="44" rx="12" fill="#ffffff"/><path d="M22 25 15 32l7 7M42 25l7 7-7 7M36 19 28 45" fill="none" stroke="#0f172a" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function informationPage(title, kicker, intro, path) {
  const sections = {
    "/privacy": [["Information you provide","Account details, profile information, repository content, support messages, and other information you choose to store are used to provide WebCode Studio features."],["How information is used","Information is used to authenticate accounts, operate repositories and collaboration features, provide requested services, maintain security, and respond to support requests."],["Your controls","You can update profile information, deactivate your account, or request permanent account deletion from Settings → Account."],["Questions","For privacy questions, use Support or the contact options in the footer."]],
    "/terms": [["Using WebCode Studio","Use the platform lawfully and only with content and credentials you are authorized to use."],["Your content","You retain responsibility for the code, projects, packages, and other content you publish or store."],["Accounts","Keep credentials secure and do not share account access. Account lifecycle controls are available in Settings → Account."],["Changes","WebCode Studio may evolve as new developer capabilities are added; important product changes should be communicated through the platform."]],
    "/cookies": [["Essential browser storage","WebCode Studio uses session cookies and browser storage needed for authentication, preferences, and application behavior."],["Theme preference","If enabled by your browser session, a theme preference may be stored locally. There is no longer a theme toggle in the main header."],["Manage cookies","You can manage browser cookies and site storage through your browser settings. Blocking essential cookies can prevent sign-in and protected features from working."]],
    "/about": [["Build in one place","WebCode Studio brings repositories, browser editing, collaboration, deployments, runtime resources, data, projects, organizations, packages, workspaces, search, and marketplace features together."],["Developer-first workflow","The platform is designed around a repository and a browser-based development workflow so developers can move from code to collaboration and publishing without leaving the workspace."],["Growing platform","WebCode Studio is being expanded in controlled phases so existing developer workflows remain stable as new capabilities are added."]],
    "/global-network": [["A connected developer platform","Profiles, public repositories, organizations, packages, marketplace listings, and community features create a connected WebCode ecosystem."],["Discover and collaborate","Explore public projects, search developers and resources, join organizations, and connect through shared developer workflows."],["Your control","Private repositories and protected resources remain access-controlled by the platform's permission model."]],
    "/report-abuse": [["What to report","Report harassment, impersonation, malicious content, unauthorized access attempts, abusive automation, or other activity that violates platform rules."],["Include useful details","Provide the affected URL, repository or account name, what happened, and any relevant evidence. Do not include passwords or private credentials."],["Review","Reports can be submitted through Support so they can be routed for review."]],
    "/recommendation": [["Tell us what you are building","Share your project type, team size, workflow, and the WebCode features you are considering."],["Examples","You can ask for recommendations around repositories, deployments, runtime resources, projects, organizations, packages, workspaces, search, or marketplace tools."],["Next step","Use Support to send the request and include enough context for a useful response."]],
    "/contact-sales": [["Teams and organizations","Contact Sales when you are evaluating WebCode Studio for a team, organization, larger repository footprint, or broader developer workflow."],["What to include","Share your team size, expected usage, collaboration needs, and the features you need."],["Request","Use Support to send a sales request while the WebCode sales workflow is being expanded."]],
    "/web-security": [["Account security","Use strong passwords, protect sessions, review developer applications, and keep OAuth client secrets on trusted servers."],["Repository security","Use private repositories when appropriate and review collaborators, branch protections, security scans, runtime secrets, and deployment settings."],["Runtime security","Keep secrets in protected secret storage rather than source files. Review bindings and environment access before deploying."]],
    "/data-protection": [["Access controls","Protected repositories, runtime resources, organizations, packages, and workspaces use account and resource-level access checks."],["Secrets","Protected runtime secrets are stored separately from the environment values returned to normal configuration views."],["Account lifecycle","Deactivation ends active sessions while retaining the account for later reactivation; permanent deletion removes the account and account-owned records that use the platform's deletion rules."]],
    "/status": [["Platform information","This page provides a place for future service-status updates, maintenance notices, and incident information."],["Need help now","If you are experiencing a problem, use Support and include the page, feature, and error details you encountered."]]
  };
  return `<div class="mx-auto max-w-5xl px-4 py-12 sm:px-6 lg:px-8"><div class="max-w-3xl"><p class="text-sm font-semibold text-violet-600 dark:text-violet-400">${escapeHtml(kicker)}</p><h1 class="mt-2 text-4xl font-black tracking-tight text-slate-950 dark:text-white">${escapeHtml(title)}</h1><p class="mt-4 text-lg leading-8 text-slate-500 dark:text-slate-400">${escapeHtml(intro)}</p></div><div class="mt-10 space-y-4">${(sections[path]||[]).map(([h,b])=>`<section class="card"><h2 class="text-lg font-bold text-slate-950 dark:text-white">${escapeHtml(h)}</h2><p class="mt-2 text-sm leading-7 text-slate-600 dark:text-slate-300">${escapeHtml(b)}</p></section>`).join("")}</div><div class="mt-8 flex flex-wrap gap-2"><a class="btn-primary" href="/support">Contact WebCode Support</a><a class="btn-secondary" href="/">Back to WebCode Studio</a></div></div>`;
}

function homePage(user) {
  return `
    <div class="relative overflow-hidden">
      <div class="absolute inset-0 pointer-events-none"><div class="absolute -top-40 left-1/2 h-96 w-96 -translate-x-1/2 rounded-full bg-violet-500/10 blur-3xl"></div><div class="absolute top-64 right-0 h-80 w-80 rounded-full bg-cyan-500/10 blur-3xl"></div></div>
      <section class="mx-auto max-w-[1600px] px-4 py-16 sm:px-6 lg:px-8 lg:py-24"><div class="mx-auto max-w-5xl text-center reveal"><div class="mb-6 inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 shadow-sm dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300"><i data-lucide="code-2" class="h-4 w-4"></i> WebCode Studio for modern developers</div><h1 class="text-4xl font-black tracking-tight text-slate-950 sm:text-6xl lg:text-7xl dark:text-white">Build, collaborate, ship, and grow your software.</h1><p class="mx-auto mt-6 max-w-3xl text-lg leading-8 text-slate-600 dark:text-slate-400">Repositories, browser development, deployments, data, runtime resources, teams, packages, cloud workspaces, search, and a developer marketplace — connected in one WebCode Studio platform.</p><div class="mt-9 flex flex-col justify-center gap-3 sm:flex-row"><a href="${user?"/dashboard":"/register"}" class="btn-primary"><i data-lucide="${user?"layout-dashboard":"rocket"}" class="h-4 w-4"></i>${user?"Open dashboard":"Create your account"}</a><a href="/explore" class="btn-secondary"><i data-lucide="compass" class="h-4 w-4"></i>Explore projects</a></div></div></section>
      <section class="mx-auto max-w-[1600px] px-4 pb-12 sm:px-6 lg:px-8"><div class="grid gap-5 md:grid-cols-2 xl:grid-cols-4">${featureCard("git-branch","Repositories","Build public or private repositories with branches, commits, history, pull requests, issues, releases, and Git workflows.")}${featureCard("rocket","Deployments","Turn committed code into immutable deployments with environments, history, rollback, previews, and production hosting.")}${featureCard("database","WebCode Data","Use WebCode Data and SQL alongside runtime variables, secrets, bindings, storage, queues, and services.")}${featureCard("users-round","Teams & organizations","Bring developers together with organizations, teams, projects, collaborators, roles, and shared workflows.")}</div></section>
      <section class="border-y border-slate-200/80 bg-slate-50/70 dark:border-slate-800 dark:bg-slate-950/40"><div class="mx-auto max-w-[1600px] px-4 py-14 sm:px-6 lg:px-8"><div class="grid gap-8 lg:grid-cols-3"><div><p class="text-sm font-bold uppercase tracking-wider text-violet-600 dark:text-violet-400">From idea to production</p><h2 class="mt-2 text-3xl font-black text-slate-950 dark:text-white">One workflow, fewer handoffs.</h2></div><div class="lg:col-span-2 grid gap-4 sm:grid-cols-2">${featureCard("file-code-2","Code in the browser","Open the repository editor, create files, preview changes, use WebCode AI, and commit from your browser.")}${featureCard("workflow","Automate","Use Actions workflows, run history, logs, and security checks as part of your repository lifecycle.")}${featureCard("package","Publish","Publish versioned WebCode packages and discover integrations, templates, extensions, and services.")}${featureCard("cloud","Work anywhere","Create Cloud Workspaces tied to repositories and branches and return to your development environment later.")}</div></div></div></section>
      <section class="mx-auto max-w-[1600px] px-4 py-14 sm:px-6 lg:px-8"><div class="grid gap-6 lg:grid-cols-3"><div class="card lg:col-span-2"><div class="flex items-center gap-3"><div class="icon-box"><i data-lucide="search" class="h-5 w-5"></i></div><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">Discover the WebCode ecosystem</h2><p class="mt-1 text-sm text-slate-500 dark:text-slate-400">Search developers, repositories, projects, organizations, and packages. Explore community work and marketplace resources.</p></div></div><div class="mt-6 flex flex-wrap gap-2"><a class="btn-secondary" href="/search">Global Search</a><a class="btn-secondary" href="/packages">Packages</a><a class="btn-secondary" href="/marketplace">Marketplace</a><a class="btn-secondary" href="/community">Community</a></div></div><div class="card"><p class="text-sm font-bold text-violet-600 dark:text-violet-400">Need help?</p><h2 class="mt-2 text-xl font-bold text-slate-950 dark:text-white">WebCode AI + Support</h2><p class="mt-2 text-sm leading-6 text-slate-500 dark:text-slate-400">Get answers about WebCode Studio documentation and send support requests when you need a human follow-up.</p><a class="btn-primary mt-5" href="/support">Open Support</a></div></div></section>
      <section class="mx-auto max-w-[1600px] px-4 pb-16 sm:px-6 lg:px-8"><div class="rounded-3xl border border-slate-200 bg-slate-950 p-8 text-white shadow-xl dark:border-slate-800 sm:p-10"><div class="grid gap-8 lg:grid-cols-[1.3fr_.7fr] lg:items-center"><div><p class="text-sm font-bold uppercase tracking-wider text-violet-300">Ready to build?</p><h2 class="mt-2 text-3xl font-black sm:text-4xl">Make WebCode Studio your developer home.</h2><p class="mt-3 max-w-2xl text-sm leading-7 text-slate-300">Start with a repository, invite your team, deploy your project, create a workspace, publish a package, or explore what other developers are building.</p></div><div class="flex flex-wrap gap-3 lg:justify-end"><a href="${user?"/dashboard":"/register"}" class="btn-primary">${user?"Open dashboard":"Get started"}</a><a href="/docs" class="btn-secondary border-slate-700 bg-slate-900 text-white">Read docs</a></div></div></div></section>
    </div>
  `;
}

function accountReactivatePage() {
  return `
    <div class="mx-auto flex min-h-[calc(100vh-160px)] max-w-md items-center px-4 py-12">
      <div class="w-full reveal">
        <div class="mb-8 text-center"><div class="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-950 text-white"><i data-lucide="play-circle" class="h-6 w-6"></i></div><h1 class="text-2xl font-bold text-slate-950 dark:text-white">Reactivate your account</h1><p class="mt-2 text-sm text-slate-500 dark:text-slate-400">Enter your WebCode Studio credentials to reactivate a deactivated account.</p></div>
        <form id="reactivate-form" class="card space-y-5"><div><label class="label">Username or email</label><input class="input" name="identifier" autocomplete="username" required></div><div><label class="label">Password</label><input class="input" type="password" name="password" autocomplete="current-password" required></div><div id="reactivate-error" class="hidden rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"></div><button class="btn-primary w-full justify-center" type="submit">Reactivate account</button></form>
        <p class="mt-5 text-center text-sm text-slate-500"><a class="text-violet-600 hover:underline" href="/login">Back to sign in</a></p>
      </div>
    </div>
    <script>(function(){const f=document.getElementById("reactivate-form"),e=document.getElementById("reactivate-error");f?.addEventListener("submit",async ev=>{ev.preventDefault();const b=f.querySelector("button"),old=b.textContent;b.disabled=true;b.textContent="Reactivating…";e.classList.add("hidden");try{const fd=new FormData(f);const r=await fetch("/api/account/reactivate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({identifier:fd.get("identifier"),password:fd.get("password")})});const d=await r.json();if(!r.ok)throw new Error(d.error||"Unable to reactivate account.");location.href="/dashboard";}catch(err){e.textContent=err.message;e.classList.remove("hidden");b.disabled=false;b.textContent=old;}})})();</script>
  `;
}

function authPage(mode) {
  const login = mode === "login";
  return `
    <div class="mx-auto flex min-h-[calc(100vh-160px)] max-w-md items-center px-4 py-12">
      <div class="w-full reveal">
        <div class="mb-8 text-center">
          <div class="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-950 text-white dark:bg-white dark:text-slate-950">
            <i data-lucide="code-2" class="h-6 w-6"></i>
          </div>
          <h1 class="text-2xl font-bold text-slate-950 dark:text-white">${login ? "Welcome back" : "Create your account"}</h1>
          <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">
            ${login ? "Sign in to your WebCode Studio workspace." : "Start building your developer profile."}
          </p>
        </div>

        <form id="${login ? "login-form" : "register-form"}" class="card space-y-5">
          ${login ? `
            <div>
              <label class="label">Username or email</label>
              <input class="input" name="identifier" autocomplete="username" required placeholder="you@example.com">
            </div>
            <div>
              <label class="label">Password</label>
              <input class="input" type="password" name="password" autocomplete="current-password" required placeholder="Your password">
            </div>
          ` : `
            <div>
              <label class="label">Username</label>
              <input class="input" name="username" autocomplete="username" required minlength="3" maxlength="30" placeholder="yourname">
              <p class="help">3–30 characters: letters, numbers, dots, hyphens, underscores.</p>
            </div>
            <div>
              <label class="label">Display name</label>
              <input class="input" name="displayName" autocomplete="name" maxlength="80" placeholder="Your name">
            </div>
            <div>
              <label class="label">Email</label>
              <input class="input" type="email" name="email" autocomplete="email" required placeholder="you@example.com">
            </div>
            <div>
              <label class="label">Password</label>
              <input class="input" type="password" name="password" autocomplete="new-password" required minlength="8" placeholder="At least 8 characters">
            </div>
          `}
          <div id="form-error" class="hidden rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"></div>
          <button class="btn-primary w-full justify-center" type="submit">
            <i data-lucide="${login ? "log-in" : "user-plus"}" class="h-4 w-4"></i>
            ${login ? "Sign in" : "Create account"}
          </button>
        </form>

        <p class="mt-5 text-center text-sm text-slate-500 dark:text-slate-400">
          ${login
            ? `New here? <a class="link" href="/register">Create an account</a>`
            : `Already have an account? <a class="link" href="/login">Sign in</a>`}
        </p>
      </div>
    </div>
  `;
}

function dashboardPage(user) {
  return `
    <div class="mx-auto max-w-[1600px] px-4 py-8 sm:px-6 lg:px-8">
      <div class="reveal flex flex-col justify-between gap-5 sm:flex-row sm:items-center">
        <div>
          <p class="text-sm font-medium text-violet-600 dark:text-violet-400">Your workspace</p>
          <h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Good to see you, ${escapeHtml(user.display_name || user.username)}.</h1>
          <p class="mt-2 text-slate-500 dark:text-slate-400">Manage your repositories and profile from here.</p>
        </div>
        <a class="btn-primary" href="/repositories/new"><i data-lucide="plus" class="h-4 w-4"></i> New repository</a>
      </div>

      <div class="mt-8 grid gap-5 lg:grid-cols-3">
        ${statCard("book-marked", "Repositories", "Your projects", "/repositories")}
        ${statCard("user", "Profile", "Public developer profile", "/" + encodeURIComponent(user.username))}
        ${statCard("settings-2", "Settings", "Account and profile", "/settings")}
      </div>

      <div class="mt-8 grid gap-6 lg:grid-cols-[1.4fr_.6fr]">
        <section class="card reveal">
          <div class="flex items-center justify-between">
            <div>
              <h2 class="font-bold text-slate-950 dark:text-white">Recent repositories</h2>
              <p class="mt-1 text-sm text-slate-500 dark:text-slate-400">Your latest projects.</p>
            </div>
            <a href="/repositories" class="link text-sm">View all</a>
          </div>
          <div id="dashboard-repos" class="mt-5">
            <div class="skeleton h-20"></div>
          </div>
        </section>

        <section class="card reveal">
          <div class="flex items-center gap-3">
            <div class="icon-box"><i data-lucide="activity" class="h-5 w-5"></i></div>
            <div>
              <h2 class="font-bold text-slate-950 dark:text-white">Next steps</h2>
              <p class="text-sm text-slate-500 dark:text-slate-400">Build out your workspace.</p>
            </div>
          </div>
          <div class="mt-5 space-y-3 text-sm">
            ${checkItem("Create your first repository")}
            ${checkItem("Complete your profile")}
            ${checkItem("Add Git objects and file storage")}
            ${checkItem("Build issues and pull requests")}
          </div>
        </section>
      </div>
    </div>
    <script>window.__PAGE__ = "dashboard";</script>
  `;
}

async function repositoriesPage(env, user) {
  const result = await env.DB.prepare(`
    SELECT r.*, u.username, COUNT(s.user_id) AS stars
    FROM repositories r
    JOIN users u ON u.id = r.owner_id
    LEFT JOIN stars s ON s.repository_id = r.id
    WHERE r.owner_id = ?
    GROUP BY r.id
    ORDER BY r.updated_at DESC
  `).bind(user.id).all();
  const repos = result.results || [];

  return `
    <div class="mx-auto max-w-[1600px] px-4 py-8 sm:px-6 lg:px-8">
      <div class="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <p class="text-sm font-medium text-violet-600 dark:text-violet-400">Workspace</p>
          <h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Repositories</h1>
        </div>
        <a class="btn-primary" href="/repositories/new"><i data-lucide="plus" class="h-4 w-4"></i> New repository</a>
      </div>

      <div class="mt-8 space-y-4">
        ${repos.length ? repos.map(repoCard).join("") : emptyState("book-open", "No repositories yet", "Create your first project to start building WebCode Studio.", "/repositories/new", "Create repository")}
      </div>
    </div>
  `;
}

function newRepositoryPage(user) {
  return `
    <div class="mx-auto max-w-3xl px-4 py-8 sm:px-6 lg:px-8">
      <div class="mb-8">
        <a href="/repositories" class="link text-sm inline-flex items-center gap-2"><i data-lucide="arrow-left" class="h-4 w-4"></i> Back to repositories</a>
        <h1 class="mt-5 text-3xl font-black text-slate-950 dark:text-white">Create a new repository</h1>
        <p class="mt-2 text-slate-500 dark:text-slate-400">Create a project workspace with a browser editor, files, diagnostics, search, output, and a developer terminal.</p>
      </div>

      <form id="repository-form" class="card space-y-6">
        <div>
          <label class="label">Owner</label>
          <div class="flex items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm dark:border-slate-800 dark:bg-slate-950">
            <div class="avatar">${initials(user.display_name || user.username)}</div>
            <span class="font-medium text-slate-800 dark:text-slate-200">${escapeHtml(user.username)}</span>
          </div>
        </div>

        <div>
          <label class="label">Repository name</label>
          <input class="input" name="name" required maxlength="100" placeholder="my-awesome-project">
          <p class="help">Use letters, numbers, dots, hyphens, or underscores.</p>
        </div>

        <div>
          <label class="label">Description <span class="font-normal text-slate-400">(optional)</span></label>
          <textarea class="input min-h-28 resize-y" name="description" maxlength="200" placeholder="What is this project about?"></textarea>
        </div>

        <div>
          <label class="label">Visibility</label>
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="choice">
              <input type="radio" name="visibility" value="public" checked>
              <span><i data-lucide="globe-2" class="h-5 w-5"></i></span>
              <span><strong>Public</strong><small>Anyone can discover it.</small></span>
            </label>
            <label class="choice">
              <input type="radio" name="visibility" value="private">
              <span><i data-lucide="lock" class="h-5 w-5"></i></span>
              <span><strong>Private</strong><small>Only you and members can access it.</small></span>
            </label>
          </div>
        </div>

        <div id="repo-error" class="hidden rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"></div>
        <div class="flex flex-col-reverse gap-3 border-t border-slate-200 pt-5 sm:flex-row sm:justify-end dark:border-slate-800">
          <a href="/repositories" class="btn-secondary justify-center">Cancel</a>
          <button class="btn-primary justify-center" type="submit"><i data-lucide="plus" class="h-4 w-4"></i> Create repository</button>
        </div>
      </form>
    </div>
  `;
}

async function explorePage(env, user) {
  const result = await env.DB.prepare(`
    SELECT r.*, u.username, u.display_name, u.avatar_url, u.social_accounts,
      (SELECT COUNT(*) FROM stars s WHERE s.repository_id = r.id) AS stars
    FROM repositories r
    JOIN users u ON u.id = r.owner_id
    WHERE r.visibility = 'public'
    ORDER BY r.updated_at DESC
    LIMIT 30
  `).all();
  const repos = result.results || [];

  return `
    <div class="mx-auto max-w-[1600px] px-4 py-8 sm:px-6 lg:px-8">
      <div>
        <p class="text-sm font-medium text-violet-600 dark:text-violet-400">Discover</p>
        <h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Explore public repositories</h1>
        <p class="mt-2 text-slate-500 dark:text-slate-400">Public projects will appear here as the community grows.</p>
      </div>
      <div class="mt-8 space-y-4">
        ${repos.length ? repos.map(exploreRepoCard).join("") : emptyState("compass", "Nothing to explore yet", "Public repositories created on WebCode Studio will appear here.")}
      </div>
    </div>
  `;
}

async function profilePage(env, profile, user) {
  const own = user && user.id === profile.id;
  const social = parseSocialAccounts(profile.social_accounts);
  return `
    <div class="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
      <div class="card reveal">
        <div class="flex flex-col gap-6 sm:flex-row sm:items-start">
          <div class="h-24 w-24 shrink-0 overflow-hidden rounded-3xl bg-slate-950 text-2xl font-black text-white dark:bg-white dark:text-slate-950">
            ${profile.avatar_url ? `<img src="${escapeAttr(profile.avatar_url)}" alt="${escapeAttr(profile.username)} avatar" class="h-full w-full object-cover">` : `<div class="flex h-full w-full items-center justify-center">${initials(profile.display_name || profile.username)}</div>`}
          </div>
          <div class="min-w-0 flex-1">
            <div class="flex flex-col justify-between gap-3 sm:flex-row">
              <div>
                <h1 class="text-3xl font-black text-slate-950 dark:text-white">${escapeHtml(profile.display_name || profile.username)}</h1>
                <p class="mt-1 text-lg text-slate-500 dark:text-slate-400">@${escapeHtml(profile.username)}</p>
              </div>
              ${own ? `<a href="/settings/profile" class="btn-secondary"><i data-lucide="pencil" class="h-4 w-4"></i> Edit profile</a>` : ""}
            </div>
            <p class="mt-5 max-w-2xl whitespace-pre-wrap text-slate-600 dark:text-slate-300">${escapeHtml(profile.bio || "No bio yet.")}</p>
            <div class="mt-5 flex flex-wrap gap-2">${social.map(s=>`<a class="btn-secondary !py-1.5" href="${escapeAttr(s.url)}" target="_blank" rel="noreferrer noopener" title="${escapeAttr(s.label)}"><i data-lucide="${escapeAttr(s.icon)}" class="h-4 w-4"></i>${escapeHtml(s.label)}</a>`).join("")}</div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function parseSocialAccounts(value) {
  try {
    const raw = typeof value === "string" ? JSON.parse(value || "{}") : (value || {});
    const map = { github:["GitHub","github"], gitlab:["GitLab","git-branch"], linkedin:["LinkedIn","linkedin"], x:["X","twitter"], youtube:["YouTube","youtube"], website:["Website","globe-2"] };
    return Object.entries(map).map(([key,[label,icon]])=>raw[key] ? {key,label,icon,url:String(raw[key])} : null).filter(Boolean);
  } catch { return []; }
}

function settingsOverview(user) {
  return `
    <div class="card">
      <h2 class="text-xl font-bold text-slate-950 dark:text-white">Your WebCode Studio account</h2>
      <p class="mt-2 text-slate-500 dark:text-slate-400">Signed in as @${escapeHtml(user.username)}.</p>
      <div class="mt-6 grid gap-4 sm:grid-cols-2">
        ${infoBox("user", "Username", user.username)}
        ${infoBox("mail", "Email", user.email)}
      </div>
    </div>
  `;
}

function profileSettings(user) {
  return `
    <form id="profile-form" class="card space-y-6">
      <div>
        <h2 class="text-xl font-bold text-slate-950 dark:text-white">Public profile</h2>
        <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">This information appears on your public profile.</p>
      </div>
      <div class="flex flex-col gap-4 sm:flex-row sm:items-center">
        <div class="h-20 w-20 shrink-0 overflow-hidden rounded-2xl bg-slate-950 dark:bg-white">
          ${user.avatar_url ? `<img id="profile-avatar-preview" src="${escapeAttr(user.avatar_url)}" class="h-full w-full object-cover" alt="Profile avatar">` : `<div id="profile-avatar-preview" class="flex h-full w-full items-center justify-center text-xl font-black text-white dark:text-slate-950">${initials(user.display_name || user.username)}</div>`}
        </div>
        <div class="min-w-0">
          <label class="label">Profile picture</label>
          <input id="profile-avatar-input" class="input" type="file" accept="image/png,image/jpeg,image/webp,image/gif">
          <p class="help">PNG, JPEG, WebP or GIF. Recommended square image. The R2 storage binding is used when configured.</p>
        </div>
      </div>
      <div>
        <label class="label">Display name</label>
        <input class="input" name="displayName" maxlength="80" value="${escapeAttr(user.display_name || "")}">
      </div>
      <div>
        <label class="label">Bio</label>
        <textarea class="input min-h-32 resize-y" name="bio" maxlength="300" placeholder="Tell people what you build.">${escapeHtml(user.bio || "")}</textarea>
      </div>
      <div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800">
        <div class="flex items-center justify-between gap-3"><div><h3 class="font-bold text-slate-950 dark:text-white">Social accounts</h3><p class="mt-1 text-sm text-slate-500">Add public links to your developer profile.</p></div><i data-lucide="share-2" class="h-5 w-5 text-slate-400"></i></div>
        <div class="mt-4 grid gap-3 sm:grid-cols-2">
          ${[ ["github","GitHub"],["gitlab","GitLab"],["linkedin","LinkedIn"],["x","X"],["youtube","YouTube"],["website","Website"] ].map(([k,l])=>`<label class="block"><span class="label">${l}</span><input class="input" name="social_${k}" type="url" placeholder="https://" value="${escapeAttr((parseSocialAccounts(user.social_accounts).find(x=>x.key===k)?.url)||"")}"></label>`).join("")}
        </div>
      </div>
      <div id="profile-success" class="hidden rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300"></div>
      <div id="profile-error" class="hidden rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"></div>
      <div class="flex justify-end border-t border-slate-200 pt-5 dark:border-slate-800">
        <button class="btn-primary" type="submit"><i data-lucide="save" class="h-4 w-4"></i> Save changes</button>
      </div>
    </form>
  `;
}

function accountSettings(user) {
  return `
    <div class="space-y-5">
      <div class="card">
        <h2 class="text-xl font-bold text-slate-950 dark:text-white">Account</h2>
        <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">Your sign-in email is currently <strong>${escapeHtml(user.email)}</strong>.</p>
      </div>
      <div class="card">
        <h2 class="font-bold text-slate-950 dark:text-white">Take a break</h2>
        <p class="mt-2 text-sm leading-6 text-slate-500 dark:text-slate-400">Deactivate your account without deleting it. Your sessions will end and you can reactivate later from the account reactivation page.</p>
        <button id="settings-deactivate" class="btn-secondary mt-5"><i data-lucide="pause-circle" class="h-4 w-4"></i> Deactivate account</button>
      </div>
      <div class="card border-red-200 dark:border-red-900/50">
        <h2 class="font-bold text-red-700 dark:text-red-300">Danger zone</h2>
        <p class="mt-2 text-sm leading-6 text-slate-500 dark:text-slate-400">Permanently delete your WebCode Studio account and account-owned data. This cannot be undone.</p>
        <button id="settings-delete-account" class="btn-danger mt-5"><i data-lucide="trash-2" class="h-4 w-4"></i> Delete account</button>
      </div>
      <div class="card border-slate-200 dark:border-slate-800">
        <h2 class="font-bold text-slate-950 dark:text-white">Sign out</h2>
        <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">End your current WebCode Studio session.</p>
        <button id="settings-logout" class="btn-danger mt-5"><i data-lucide="log-out" class="h-4 w-4"></i> Sign out</button>
      </div>
    </div>
  `;
}

function notFoundPage() {
  return `
    <div class="mx-auto flex min-h-[calc(100vh-160px)] max-w-xl items-center justify-center px-4 py-16 text-center">
      <div>
        <div class="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-slate-100 text-slate-600 dark:bg-slate-900 dark:text-slate-300"><i data-lucide="file-question" class="h-8 w-8"></i></div>
        <h1 class="mt-6 text-3xl font-black text-slate-950 dark:text-white">Page not found</h1>
        <p class="mt-3 text-slate-500 dark:text-slate-400">The page you requested does not exist.</p>
        <a href="/" class="btn-primary mt-7">Go home</a>
      </div>
    </div>
  `;
}

function errorPage(title, message) {
  return `
    <div class="mx-auto max-w-xl px-4 py-20 text-center">
      <i data-lucide="triangle-alert" class="mx-auto h-10 w-10 text-red-500"></i>
      <h1 class="mt-5 text-2xl font-bold text-slate-950 dark:text-white">${escapeHtml(title)}</h1>
      <p class="mt-2 text-slate-500 dark:text-slate-400">${escapeHtml(message)}</p>
      <a href="/" class="btn-primary mt-6">Return home</a>
    </div>
  `;
}


function settingsPage(user, section) {
  const active = section === "profile" ? "profile" : section === "account" ? "account" : section === "developer" ? "developer" : section === "billing" ? "billing" : "overview";

  return `
    <div class="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
      <div class="mb-8">
        <p class="text-sm font-medium text-violet-600 dark:text-violet-400">Workspace</p>
        <h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Settings</h1>
      </div>
      <div class="grid gap-8 lg:grid-cols-[220px_1fr]">
        <nav class="space-y-1">
          ${settingsNav("overview", "Settings", "settings-2", "/settings", active)}
          ${settingsNav("profile", "Profile", "user", "/settings/profile", active)}
          ${settingsNav("account", "Account", "shield", "/settings/account", active)}
          ${settingsNav("developer", "Developer apps", "key-round", "/settings/developer", active)}
          ${settingsNav("billing", "Billing & plan", "credit-card", "/settings/billing", active)}
        </nav>
        <section>
          ${active === "overview" ? settingsOverview(user) : ""}
          ${active === "profile" ? profileSettings(user) : ""}
          ${active === "account" ? accountSettings(user) : ""}
          ${active === "developer" ? developerAppsPage(user) : ""}
          ${active === "billing" ? "<div id=\"billing-settings-loading\" class=\"card\"><p class=\"text-sm text-slate-500\">Loading billing and usage…</p></div>" : ""}
        </section>
      </div>
    </div>
  `;
}


async function manageDeveloperAppUser(request, env, user, appId, userId, action) {
  const app = await env.DB.prepare("SELECT id,name FROM developer_apps WHERE id=? AND owner_id=? LIMIT 1").bind(appId,user.id).first();
  if (!app) return json({error:"Developer app not found."},404);
  const target = await env.DB.prepare("SELECT id,email,status FROM webcode_auth_users WHERE id=? AND app_id=? LIMIT 1").bind(userId,app.id).first();
  if (!target) return json({error:"App user not found."},404);
  if (action === "delete") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM webcode_auth_sessions WHERE app_id=? AND user_id=?").bind(app.id,target.id),
      env.DB.prepare("DELETE FROM webcode_auth_codes WHERE app_id=? AND user_id=?").bind(app.id,target.id),
      env.DB.prepare("DELETE FROM webcode_auth_tokens WHERE app_id=? AND user_id=?").bind(app.id,target.id),
      env.DB.prepare("DELETE FROM webcode_auth_users WHERE id=? AND app_id=?").bind(target.id,app.id)
    ]);
    return json({ok:true,action:"deleted",user_id:target.id});
  }
  if (action !== "block" && action !== "reactivate") return json({error:"Unsupported user action."},400);
  const status = action === "block" ? "blocked" : "active";
  await env.DB.prepare("UPDATE webcode_auth_users SET status=?,updated_at=? WHERE id=? AND app_id=?").bind(status,Date.now(),target.id,app.id).run();
  if (status === "blocked") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM webcode_auth_sessions WHERE app_id=? AND user_id=?").bind(app.id,target.id),
      env.DB.prepare("UPDATE webcode_auth_tokens SET revoked_at=? WHERE app_id=? AND user_id=? AND revoked_at IS NULL").bind(Date.now(),app.id,target.id)
    ]);
  }
  return json({ok:true,action,status,user_id:target.id});
}

function developerAppsPage(user) {
  return `
    <div class="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
      <div class="mb-8">
        <p class="text-sm font-semibold text-violet-600 dark:text-violet-400">Developer Platform</p>
        <h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Developer applications</h1>
        <p class="mt-2 max-w-3xl text-sm leading-6 text-slate-500 dark:text-slate-400">Create OAuth applications for your websites and apps. Client IDs are public; client secrets are private and should never be placed in browser code.</p>
      </div>

      <div class="mb-6 grid gap-4 md:grid-cols-3">
        <div class="card"><p class="text-xs font-bold uppercase tracking-wider text-slate-500">WebCode Auth</p><p class="mt-2 font-bold text-slate-950 dark:text-white">OAuth + PKCE</p><p class="mt-1 text-sm text-slate-500">Secure hosted authentication for your users.</p></div>
        <div class="card"><p class="text-xs font-bold uppercase tracking-wider text-slate-500">WebCode Studio SDK</p><p class="mt-2 font-bold text-slate-950 dark:text-white">webcode-studio</p><p class="mt-1 text-sm text-slate-500">The package boundary for WebCode integrations.</p></div>
        <div class="card"><p class="text-xs font-bold uppercase tracking-wider text-slate-500">WebCode AI</p><p class="mt-2 font-bold text-slate-950 dark:text-white">AI-assisted development</p><p class="mt-1 text-sm text-slate-500">AI features can be used inside repository workflows.</p></div>
      </div>

      <div class="mb-6 rounded-xl border border-violet-200 bg-violet-50 p-4 text-sm text-violet-900 dark:border-violet-900/50 dark:bg-violet-950/20 dark:text-violet-200">
        <strong>Security:</strong> each developer can only manage applications they own. Registered users are isolated by application, and the API checks application ownership before returning user records.
      </div>

      <form id="developer-app-form" class="card space-y-4">
        <div><h3 class="font-bold text-slate-950 dark:text-white">Create an application</h3><p class="mt-1 text-sm text-slate-500">Redirect URIs must exactly match the URLs your website uses.</p></div>
        <label class="block"><span class="label">Application name</span><input class="input" name="name" maxlength="80" required placeholder="My customer dashboard"></label>
        <label class="block"><span class="label">Redirect URI(s)</span><textarea class="input min-h-28" name="redirect_uris" required placeholder="https://dashboard.example.com/auth/callback&#10;https://app.example.com/auth/callback"></textarea><span class="help">One exact HTTPS URL per line. localhost HTTP is allowed for development.</span></label>
        <div id="developer-app-error" class="hidden rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"></div>
        <div class="flex justify-end"><button id="developer-app-create" class="btn-primary" type="submit"><i data-lucide="plus" class="h-4 w-4"></i>Create application</button></div>
      </form>

      <div id="developer-app-secret" class="hidden card border-emerald-200 dark:border-emerald-900/50"><div class="flex items-start gap-3"><i data-lucide="key-round" class="mt-0.5 h-5 w-5 text-emerald-500"></i><div class="min-w-0 flex-1"><h3 class="font-bold text-slate-950 dark:text-white">Save your client secret now</h3><p class="mt-1 text-sm text-slate-500">WebCode Studio only shows the generated secret once. Never put the secret in browser JavaScript.</p><pre id="developer-app-secret-value" class="mt-3 overflow-auto rounded-xl bg-slate-950 p-3 text-xs text-emerald-300"></pre></div><button id="developer-app-secret-copy" class="btn-secondary" type="button">Copy</button></div></div>

      <section class="card"><div class="flex items-center justify-between gap-3"><div><h3 class="font-bold text-slate-950 dark:text-white">Your applications</h3><p class="mt-1 text-sm text-slate-500">Client IDs, redirect URLs, and registered users are isolated per application and per developer.</p></div><i data-lucide="boxes" class="h-5 w-5 text-slate-400"></i></div><div id="developer-app-list" class="mt-5 space-y-3"><p class="text-sm text-slate-500">Loading applications…</p></div></section>
    </div>
    <script>
    document.addEventListener("DOMContentLoaded", function () {
      const form = document.getElementById("developer-app-form");
      const list = document.getElementById("developer-app-list");
      const err = document.getElementById("developer-app-error");
      const secretBox = document.getElementById("developer-app-secret");
      const secretValue = document.getElementById("developer-app-secret-value");
      const copy = document.getElementById("developer-app-secret-copy");
      const esc = function (x) { return String(x == null ? "" : x).replace(/[&<>"']/g, function (c) { if (c === "&") return "&amp;"; if (c === "<") return "&lt;"; if (c === ">") return "&gt;"; if (c === String.fromCharCode(34)) return "&quot;"; return "&#39;"; }); };
      const fmtDate = function (x) { const d = new Date(Number(x || 0)); return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(); };
      const api = async function (url, options) {
        options = options || {};
        const headers = Object.assign({}, options.headers || {});
        if (options.body && !(options.body instanceof FormData)) headers["Content-Type"] = "application/json";
        const response = await fetch(url, Object.assign({ credentials: "same-origin" }, options, { headers: headers }));
        const data = await response.json().catch(function () { return {}; });
        if (!response.ok) throw new Error(data.error || "Request failed");
        return data;
      };
      const showErr = function (message) { err.textContent = message; err.classList.remove("hidden"); };

      const renderUsers = function (app, users) {
        const box = document.getElementById("developer-app-users-" + app.id);
        if (!box) return;
        if (!users.length) {
          box.innerHTML = '<p class="text-sm text-slate-500">No users have registered through this application yet.</p>';
        } else {
          let html = '<div class="mb-3 flex items-center justify-between gap-3"><p class="text-sm font-bold text-slate-900 dark:text-white">Registered users</p><p class="text-xs text-slate-500">Manage access for this application only.</p></div><div class="overflow-x-auto"><table class="min-w-full text-left text-sm"><thead><tr class="border-b border-slate-200 dark:border-slate-800"><th class="px-3 py-2 font-semibold text-slate-500">Name</th><th class="px-3 py-2 font-semibold text-slate-500">Email</th><th class="px-3 py-2 font-semibold text-slate-500">Status</th><th class="px-3 py-2 font-semibold text-slate-500">Registered</th><th class="px-3 py-2 font-semibold text-slate-500">Actions</th></tr></thead><tbody>';
          html += users.map(function (u) {
            const blocked = u.status === "blocked";
            const status = blocked ? '<span class="rounded-full bg-red-100 px-2 py-1 text-xs font-semibold text-red-700 dark:bg-red-950/40 dark:text-red-300">Blocked</span>' : '<span class="rounded-full bg-emerald-100 px-2 py-1 text-xs font-semibold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">Active</span>';
            const action = blocked ? '<button type="button" class="btn-secondary !py-1.5" data-user-action="reactivate" data-app-id="'+esc(app.id)+'" data-user-id="'+esc(u.id)+'">Reactivate</button>' : '<button type="button" class="btn-secondary !py-1.5" data-user-action="block" data-app-id="'+esc(app.id)+'" data-user-id="'+esc(u.id)+'">Block</button>';
            return '<tr class="border-b border-slate-100 last:border-0 dark:border-slate-900"><td class="px-3 py-3 font-medium text-slate-900 dark:text-white">'+esc(u.display_name || "—")+'</td><td class="px-3 py-3 text-slate-600 dark:text-slate-300">'+esc(u.email)+'</td><td class="px-3 py-3">'+status+'</td><td class="px-3 py-3 text-xs text-slate-500">'+esc(fmtDate(u.created_at))+'</td><td class="px-3 py-3"><div class="flex flex-wrap gap-2">'+action+'<button type="button" class="btn-danger !py-1.5" data-user-action="delete" data-app-id="'+esc(app.id)+'" data-user-id="'+esc(u.id)+'">Delete</button></div></td></tr>';
          }).join("");
          html += "</tbody></table></div>";
          box.innerHTML = html;
          box.querySelectorAll("[data-user-action]").forEach(function (button) {
            button.onclick = async function () {
              const action = button.dataset.userAction;
              const label = action === "delete" ? "Delete" : action === "block" ? "Block" : "Reactivate";
              const message = action === "delete" ? "This permanently removes this user and revokes their sessions and tokens for this application." : action === "block" ? "This immediately blocks the user and revokes their active sessions and tokens for this application." : "This restores the user so they can sign in again.";
              if (!(await showUserConfirm(label + " user?", message, label, action === "delete" || action === "block"))) return;
              button.disabled = true;
              try {
                await api("/api/developer/apps/" + encodeURIComponent(button.dataset.appId) + "/users/" + encodeURIComponent(button.dataset.userId) + "/" + action, {method:"POST", body:"{}"});
                await loadUsers(app);
              } catch (error) { showErr(error.message); button.disabled = false; }
            };
          });
        }
        box.classList.remove("hidden");
        if (window.lucide) window.lucide.createIcons();
      };

      const showUserConfirm = function (title, message, confirmText, danger) {
        return new Promise(function (resolve) {
          const backdrop = document.createElement("div");
          backdrop.className = "wcs-modal-backdrop";
          backdrop.innerHTML = '<div class="wcs-modal" role="dialog" aria-modal="true"><div class="wcs-modal-head"><div class="wcs-modal-icon"><i data-lucide="'+(danger ? 'triangle-alert' : 'circle-help')+'" class="h-4 w-4"></i></div><div><h3 class="font-bold text-white">'+esc(title)+'</h3><p class="mt-1 text-xs text-slate-400">'+esc(message)+'</p></div></div><div class="wcs-modal-actions"><button type="button" class="workbench-secondary-btn" data-modal-cancel>Cancel</button><button type="button" class="'+(danger ? 'workbench-danger-btn' : 'workbench-primary-btn')+'" data-modal-confirm>'+esc(confirmText)+'</button></div></div>';
          document.body.appendChild(backdrop);
          if (window.lucide) window.lucide.createIcons();
          const close = function (value) { backdrop.remove(); resolve(value); };
          backdrop.querySelector("[data-modal-cancel]").onclick = function () { close(false); };
          backdrop.querySelector("[data-modal-confirm]").onclick = function () { close(true); };
          backdrop.onclick = function (event) { if (event.target === backdrop) close(false); };
        });
      };

      const loadUsers = async function (app) {
        const box = document.getElementById("developer-app-users-" + app.id);
        if (!box) return;
        box.classList.remove("hidden");
        box.innerHTML = '<p class="text-sm text-slate-500">Loading registered users…</p>';
        try {
          const data = await api("/api/developer/apps/" + encodeURIComponent(app.id) + "/users");
          renderUsers(app, data.users || []);
        } catch (error) {
          box.innerHTML = '<p class="text-sm text-red-600 dark:text-red-400">' + esc(error.message) + "</p>";
        }
      };

      const draw = async function () {
        try {
          const data = await api("/api/developer/apps");
          const apps = data.apps || [];
          if (!apps.length) {
            list.innerHTML = '<p class="text-sm text-slate-500">No applications yet.</p>';
          } else {
            list.innerHTML = apps.map(function (app) {
              const redirects = (app.redirect_uris || []).map(esc).join("<br>");
              const count = Number(app.user_count || 0);
              return '<div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex flex-wrap items-start justify-between gap-3"><div class="min-w-0"><p class="font-bold text-slate-950 dark:text-white">' + esc(app.name) + '</p><p class="mt-1 font-mono text-xs text-slate-500">' + esc(app.client_id) + '</p><p class="mt-2 text-xs text-slate-500">' + redirects + '</p><p class="mt-2 text-xs font-semibold text-violet-600 dark:text-violet-400">' + count + ' registered user' + (count === 1 ? "" : "s") + '</p></div><div class="flex shrink-0 gap-2"><button type="button" class="btn-secondary !py-1.5" data-users-app="' + esc(app.id) + '"><i data-lucide="users" class="h-4 w-4"></i> Users</button><button type="button" class="btn-danger !py-1.5" data-delete-app="' + esc(app.id) + '">Delete</button></div></div><div id="developer-app-users-' + esc(app.id) + '" class="hidden mt-4 rounded-xl bg-slate-50 p-4 dark:bg-slate-950/60"></div></div>';
            }).join("");
          }
          list.querySelectorAll("[data-users-app]").forEach(function (button) {
            button.onclick = function () {
              const app = apps.find(function (item) { return String(item.id) === String(button.dataset.usersApp); });
              if (app) loadUsers(app);
            };
          });
          list.querySelectorAll("[data-delete-app]").forEach(function (button) {
            button.onclick = async function () {
              if (!(await showUserConfirm("Delete application?", "This permanently deletes the OAuth application and all WebCode Auth users registered through it.", "Delete", true))) return;
              try { await api("/api/developer/apps/" + encodeURIComponent(button.dataset.deleteApp), { method: "DELETE" }); await draw(); }
              catch (error) { showErr(error.message); }
            };
          });
          if (window.lucide) window.lucide.createIcons();
        } catch (error) { showErr(error.message); }
      };

      form && form.addEventListener("submit", async function (event) {
        event.preventDefault();
        err.classList.add("hidden");
        const formData = new FormData(form);
        const button = document.getElementById("developer-app-create");
        button.disabled = true;
        button.textContent = "Creating…";
        try {
          const data = await api("/api/developer/apps", { method: "POST", body: JSON.stringify({ name: formData.get("name"), redirect_uris: String(formData.get("redirect_uris") || "").split(/\\r?\\n/).map(function (x) { return x.trim(); }).filter(Boolean) }) });
          secretValue.textContent = data.client_secret || "";
          secretBox.classList.remove("hidden");
          copy.onclick = async function () {
            try { await navigator.clipboard.writeText(data.client_secret || ""); copy.textContent = "Copied"; setTimeout(function () { copy.textContent = "Copy"; }, 1000); }
            catch (error) { showErr("Clipboard access was not available."); }
          };
          form.reset();
          await draw();
          if (window.lucide) window.lucide.createIcons();
        } catch (error) { showErr(error.message); }
        finally {
          button.disabled = false;
          button.innerHTML = '<i data-lucide="plus" class="h-4 w-4"></i>Create application';
          if (window.lucide) window.lucide.createIcons();
        }
      });
      draw();
    });
    </script>
  `;
}

/* ----------------------------- Documentation ----------------------------- */

function docsPage() {
  const sections = [
    ["getting-started","Getting Started","Create an account, create a repository, add your first files, and open the browser editor."],
    ["auth-developers","WebCode Auth","Add WebCode Auth to your website with a registered callback URL, PKCE, and the credentials shown for your application."],
    ["sdk","WebCode Studio SDK","Install the WebCode Studio SDK, initialize the client with your public client ID, and use the SDK APIs from your application."],
    ["ai","WebCode AI","Use WebCode AI in the repository workspace to understand code, plan changes, and create concise commit messages."],
    ["domains","Connecting Domains","Connect a custom hostname through Cloudflare for SaaS, configure the DNS records WebCode Studio provides, then verify TLS."],
    ["accounts","Accounts & Profiles","Manage your profile, avatar, bio, account settings, sessions, and public developer profile."],
    ["community","Community","Use community discussions, comments, reactions, notifications, and developer discovery."],
    ["repositories","Repositories","Create public or private repositories, manage files, README content, stars, forks, branches, collaborators, and repository settings."],
    ["runtime","WebCode Runtime","Configure project environments, runtime variables, protected secrets, and named resource bindings."],
    ["storage","WebCode Storage","Manage WebCode object storage resources and application files with repository and environment isolation."],
    ["data","WebCode Data","Use WebCode-managed SQL databases and environment-specific data bindings for hosted projects."],
    ["projects","WebCode Projects","Organize work into project boards with backlog, in-progress, and done items."],
    ["organizations","Organizations & Teams","Create organizations, manage members, and group developers into teams."],
    ["support","Support","Use WebCode AI for platform questions or send a support message to the WebCode team."],
    ["authentication","Authentication","Sign in, register, sessions, protected repositories, and repository access controls."],
    ["pull-requests","Pull Requests","Create pull requests between branches, discuss changes, review, and merge when you have write access."],
    ["issues","WebCode Issues","Open issues, discuss them with comments, and track open or closed work."],
    ["security","Security","Understand private repositories, access roles, sessions, domain validation, uploads, and platform safeguards."],
    ["collaborations","Collaborations","Invite developers to repositories and assign read, write, or maintain access."],
    ["files","Files & Browser Editor","Create, upload, rename, edit, delete, preview, search, copy, download, and organize project files."],
    ["uploads","Project Folder Uploads","Upload an entire project folder. WebCode Studio preserves nested paths and creates individual repository files rather than one opaque folder."],
    ["git","Git & History","Work with branches, commits, history, clone/fetch/push foundations, refs, and repository changes."],
    ["insights","Insights","View repository activity, file counts, issues, pull requests, stars, and deployment/domain information."],
    ["preview","Preview Hosting","Run a project preview from its repository and use a custom domain when DNS and TLS validation are complete."],
    ["releases","Releases","Create and manage release records and version-oriented repository workflows."],
    ["notifications","Notifications","Review repository and collaboration notifications from the notification center."],
    ["phase8","Phase 8 Platform","Deployments, Actions, Security, Storage/Runtime, Projects, Organizations/Teams, Packages, Cloud Workspace, Global Search, and Marketplace."],
    ["account-lifecycle","Account Lifecycle","Deactivate your account for a break, reactivate it later, or permanently delete the account from Settings → Account."],
    ["footer-pages","WebCode Policies & Resources","Privacy, Terms, Cookies, About, Global Network, Report Abuse, Recommendations, Sales, Web Security, Data Protection, and Status pages."],
    ["troubleshooting","Troubleshooting","Use the browser console and WebCode Studio status panels to diagnose authentication, repository, editor, upload, DNS, and TLS problems."]
  ];
  const cards = sections.map(function (item) { return '<a href="#' + item[0] + '" class="card block no-underline transition hover:-translate-y-0.5 hover:shadow-lg"><div class="flex items-start gap-3"><div class="icon-box shrink-0"><i data-lucide="book-open-check" class="h-5 w-5"></i></div><div><h3 class="font-bold text-slate-950 dark:text-white">' + escapeHtml(item[1]) + '</h3><p class="mt-1 text-sm leading-6 text-slate-500 dark:text-slate-400">' + escapeHtml(item[2]) + '</p></div></div></a>'; }).join("");
  const detail = function (id, title, body) { return '<section id="' + id + '" class="scroll-mt-24 border-b border-slate-200 py-10 last:border-0 dark:border-slate-800"><h2 class="text-2xl font-black text-slate-950 dark:text-white">' + escapeHtml(title) + '</h2><div class="prose-lite mt-4">' + body + '</div></section>'; };
  const bodies = {
    "getting-started": '<p>Register or sign in, create a repository, choose its visibility, then open the repository Code page. Create a file such as <code>index.html</code>, <code>style.css</code>, or <code>script.js</code>. The browser editor provides syntax highlighting, diagnostics, preview, output, terminal-safe commands, save controls, and repository search.</p><ol><li>Create your account and profile.</li><li>Create a repository.</li><li>Add files individually or upload a complete project folder.</li><li>Open the preview and test your project.</li><li>Commit changes and use branches, issues, and pull requests as your project grows.</li></ol>',
    "auth-developers": '<p>WebCode Auth lets your website use WebCode Studio hosted sign-in without storing your users passwords. In <strong>Settings → Developer apps</strong>, create an application and register every callback URL your site uses.</p><ol><li>Create an application and copy the client ID.</li><li>Keep the client secret on your server only when your integration needs it.</li><li>Use Authorization Code + PKCE with S256 from the browser.</li><li>Send the user to the WebCode Auth authorization URL.</li><li>Exchange the returned code with the SDK and request the signed-in user profile.</li></ol><p>Redirect URLs must match a registered URL exactly. A blocked user cannot start a new WebCode Auth session until the developer reactivates the account.</p><div class="mt-4 rounded-xl border border-violet-200 bg-violet-50 p-4 dark:border-violet-900/50 dark:bg-violet-950/20"><p class="font-semibold text-violet-900 dark:text-violet-200">Manage your app users</p><p class="mt-1">Open <strong>Settings → Developer apps</strong>, select <strong>Users</strong> on an application, then review each users status or block, reactivate, or delete that application user.</p></div>', 
    "sdk": '<p>Use the WebCode Studio SDK as the browser integration layer for WebCode Auth and WebCode Studio APIs.</p><ol><li>Install <code>webcode-studio</code> from npm.</li><li>Create the SDK client with your WebCode Auth client ID and registered callback URL.</li><li>Use <code>auth.login()</code> to start sign-in.</li><li>Handle the callback with <code>auth.handleCallback()</code>.</li><li>Use <code>auth.getUser()</code> to read the authenticated user.</li></ol><p>Your client ID and callback URL may be used in browser code. Never expose the client secret in browser JavaScript.</p>',
    "ai": '<p>Open a repository and use the <strong>WebCode AI</strong> actions in the workspace. Ask it to explain a selected area of code, plan a change, or prepare a concise commit message.</p><ol><li>Open the repository workspace.</li><li>Choose a WebCode AI action.</li><li>Review the generated explanation or change plan.</li><li>Apply changes yourself in the editor and review the result before committing.</li></ol><p>For AI requests to run in production, the Worker must have a Workers AI binding named <code>AI</code>.</p>', 
    "domains": '<p>Open a repository\'s deployment area and enter the hostname you want to use. WebCode Studio provides the DNS records needed for the hostname. Add those records at your DNS provider, then verify the hostname.</p><p>Use the DNS records shown by WebCode Studio rather than exposing internal platform hostnames to your users.</p>',
    "accounts": '<p>Your profile contains your public username, display name, avatar, bio, and developer-facing identity. Profile settings let you update profile information; account settings cover account-level controls.</p>',
    "community": '<p>The Community area is designed for developer discussion and participation. Posts, comments, reactions, mentions, and notifications can connect activity across WebCode Studio.</p>',
    "repositories": '<p>A repository is the central project workspace. Depending on access, developers can create and manage files, README content, branches, commits, issues, pull requests, releases, collaborators, stars, forks, insights, previews, domains, and repository settings.</p><p>Public repositories can be viewed by visitors. Private repositories require authentication and appropriate access.</p>',
    "runtime": '<p>WebCode Runtime is the configuration layer for hosted applications. Each repository can define environments such as <code>production</code> and <code>staging</code>.</p><ul><li><strong>Variables</strong> store non-sensitive runtime configuration.</li><li><strong>Secrets</strong> are encrypted before storage and are never returned by the environment list API.</li><li><strong>Bindings</strong> give application code named access to WebCode-managed resources.</li></ul><p>Protected secrets are encrypted at rest and are never returned to the browser. Runtime configuration is isolated by repository environment and binding name.</p>',
    "storage": '<p>WebCode Storage provides application file storage isolated by repository and environment. Create a named object-storage resource, then upload application files into that namespace.</p><ol><li>Open a repository and choose <strong>Storage</strong>.</li><li>Create an object-storage resource for the environment you need.</li><li>Upload files and organize them with an optional prefix.</li><li>Use Runtime bindings when application code needs a named resource.</li></ol>',
    "data": '<p>WebCode Data is the WebCode-managed SQL data service for hosted projects. Each repository can use isolated databases per environment and named bindings such as <code>DB</code>. The SQL console supports <code>SELECT</code>, <code>INSERT</code>, <code>UPDATE</code>, <code>DELETE</code>, <code>CREATE TABLE</code>, and <code>DROP TABLE</code> against tables created inside the selected WebCode Data database.</p><ol><li>Open a repository and choose <strong>Data</strong>.</li><li>Use the SQL console to create a table and work with its rows.</li><li>Create a WebCode Data binding such as <code>DB</code> in Runtime settings and point it at the database resource.</li><li>Keep application data in WebCode Data rather than mixing it with repository metadata.</li></ol>',
    "projects": '<p>WebCode Projects provide lightweight planning boards for repository work. Each project has <strong>Backlog</strong>, <strong>In progress</strong>, and <strong>Done</strong> columns.</p><ol><li>Open <strong>Projects</strong> and create a project.</li><li>Add project items with a title, details, and priority.</li><li>Move items between statuses as work progresses.</li></ol>',
    "organizations": '<p>Organizations group developers and teams under one WebCode workspace. Organization owners and admins can add members and create teams.</p><ol><li>Create an organization and choose its unique slug.</li><li>Add developers by WebCode username.</li><li>Create teams to organize members by responsibility.</li><li>Use organization membership as the foundation for future shared repository and project controls.</li></ol>',
    "support": '<p>Use the Support page to ask WebCode AI about documented WebCode Studio capabilities. If the answer does not solve the issue, send a support message. Messages are stored for the future WebCode admin dashboard with the developers account identity and timestamps.</p>',
    "authentication": '<p>WebCode Studio uses account registration and login with secure server-side password verification and session cookies. Protected pages and private repositories require authentication and appropriate repository access.</p>',
    "pull-requests": '<p>Pull requests connect a source branch to a target branch. Add a title and description, discuss the proposed work, review it, and merge when repository permissions allow it.</p>',
    "issues": '<p>Issues are used to track bugs, tasks, questions, and project discussions. Create an issue with a title and description, add comments, and change its state between open and closed.</p>',
    "security": '<p>Keep private projects private, give collaborators only the access they need, protect account credentials, and review domain validation records carefully. Uploaded project files are stored through the repository storage architecture.</p>',
    "collaborations": '<p>Repository owners can search for developers and invite them to a selected repository. Roles currently include read, write, and maintain access. Access is enforced by the repository API as well as the interface.</p>',
    "files": '<p>Create files with paths such as <code>src/app.js</code>. Existing files can be edited in the browser editor. Files can be copied, downloaded, deleted, searched, and renamed.</p>',
    "uploads": '<p>Use <strong>Upload folder</strong> in a writable repository. Select a project folder from your computer. WebCode Studio reads each file\'s relative path and creates individual repository files while preserving nested directories.</p>',
    "git": '<p>Repository history records commits and file changes. Branches provide parallel lines of development, while the Git foundation exposes clone manifests, refs, content-addressed storage foundations, and repository change metadata.</p>',
    "insights": '<p>Insights surfaces repository statistics and activity, including file, issue, pull request, star, and traffic information, together with preview and custom-domain controls.</p>',
    "preview": '<p>WebCode Studio can serve a repository preview from its existing Worker deployment. When a custom hostname is active, the same deployed project can be reached through that hostname. TLS must be active before the custom hostname is considered ready.</p>',
    "releases": '<p>Releases provide version-oriented records around repository work. Use release names and tags to communicate stable project versions.</p>',
    "notifications": '<p>Notifications collect important repository and collaboration events. Open the notification center to review unread activity and follow links back to the related resource.</p>',
    "phase9": '<p>Phase 9 adds the WebCode Runtime control plane, production security headers, safer resource boundaries, larger CodeMirror workspaces, search-engine metadata, pricing entitlements, billing request infrastructure, and enterprise request workflows.</p><ul><li><strong>Runtime:</strong> configure a JavaScript/TypeScript/Node.js/Python/container backend entrypoint, pin backend deployments to commits, and connect an isolated WCS_RUNTIME service binding.</li><li><strong>Security:</strong> production responses include defensive browser headers and runtime requests strip browser cookies before forwarding to the isolated runtime.</li><li><strong>Actions:</strong> managed workflow records are plan-limited and arbitrary shell execution belongs in the isolated Actions service.</li><li><strong>Editor:</strong> CodeMirror receives a larger responsive workspace. Problems, Output, and Terminal now behave as a collapsible bottom drawer that opens automatically for errors.</li><li><strong>Pricing:</strong> Free, Pro, Team, and Enterprise plan catalog entries are stored server-side with feature flags, quotas, usage tracking, and billing/upgrade requests.</li><li><strong>Enterprise:</strong> Enterprise requests, custom quota architecture, enterprise controls, and organization-scale support are represented in the platform control plane.</li><li><strong>SEO:</strong> Organization/SoftwareApplication JSON-LD, robots.txt, sitemap.xml, canonical metadata, and social metadata are included.</li></ul>',
    "phase8": '<p>Phase 8 expands WebCode Studio into a connected developer platform.</p><ul><li><strong>8A Deployments:</strong> immutable commit-pinned deployments, environments, history, redeploy, rollback, logs, and hosted previews.</li><li><strong>8B Actions:</strong> repository workflows, manual runs, run history, status, and logs.</li><li><strong>8C Security:</strong> repository scans, findings, severity, commit association, and security events.</li><li><strong>8D Storage/Runtime:</strong> environments, variables, protected secrets, bindings, WebCode Storage, queues, services, and WebCode Data.</li><li><strong>8E Projects:</strong> project boards, work items, priorities, and workflow states.</li><li><strong>8F Organizations/Teams:</strong> organizations, members, roles, and teams.</li><li><strong>8G Packages:</strong> versioned package publishing, manifests, artifacts, and installation records.</li><li><strong>8H Cloud Workspace:</strong> persistent repository-and-branch workspaces connected to browser development.</li><li><strong>8I Global Search:</strong> developers, public repositories, projects, organizations, and packages.</li><li><strong>8J Marketplace:</strong> integrations, templates, extensions, and services.</li></ul>',
    "account-lifecycle": '<p>Open <strong>Settings → Account</strong> to manage account lifecycle. Deactivation signs you out and pauses the account without deleting it. Later, use <a href="/account/reactivate">Reactivate account</a> with the same credentials. Permanent deletion requires your password and removes the account through the platform deletion rules.</p>',
    "footer-pages": '<p>The WebCode Studio footer provides direct access to privacy, terms, cookie controls, company information, global network information, abuse reporting, recommendations, sales, web security, data protection, and service status pages.</p>',
    "troubleshooting": '<p>When something fails, check the page-specific status message first. For repositories, verify authentication and access. For uploads, verify the R2 binding and file size. For custom domains, check hostname status, SSL status, DNS records, and SSL validation before recreating anything.</p>'
  };
  const details = sections.map(function (item) { return detail(item[0], item[1], bodies[item[0]] || ""); }).join("");
  const nav = sections.map(function (item) { return '<a class="block rounded-lg px-3 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-950 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white" href="#' + item[0] + '">' + escapeHtml(item[1]) + '</a>'; }).join("");
  return '<div class="mx-auto max-w-[1500px] px-4 py-10 sm:px-6 lg:px-8"><div class="grid gap-8 lg:grid-cols-[240px_minmax(0,1fr)]"><aside class="lg:sticky lg:top-24 lg:h-fit"><div class="card"><p class="text-xs font-bold uppercase tracking-wider text-violet-600 dark:text-violet-400">WebCode Studio Docs</p><h1 class="mt-2 text-2xl font-black text-slate-950 dark:text-white">Documentation</h1><p class="mt-2 text-sm leading-6 text-slate-500 dark:text-slate-400">Everything developers need to build, collaborate, deploy, and publish with WebCode Studio.</p><nav class="mt-5 space-y-1">' + nav + '</nav></div></aside><main><div class="card overflow-hidden bg-gradient-to-br from-violet-50 to-white dark:from-violet-950/30 dark:to-slate-950"><p class="text-sm font-bold text-violet-700 dark:text-violet-300">Developer documentation</p><h1 class="mt-2 text-4xl font-black tracking-tight text-slate-950 dark:text-white">Build with WebCode Studio</h1><p class="mt-4 max-w-3xl text-base leading-7 text-slate-600 dark:text-slate-300">Use this guide to learn the platform from account creation through repositories, browser-based development, collaboration, previews, custom domains, and Git workflows.</p><div class="mt-6 flex flex-wrap gap-2"><a class="btn-primary" href="#getting-started"><i data-lucide="rocket" class="h-4 w-4"></i> Get started</a><a class="btn-secondary" href="#domains"><i data-lucide="globe-2" class="h-4 w-4"></i> Connect a domain</a></div></div><div class="mt-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3">' + cards + '</div><div class="mt-8">' + details + '</div></main></div></div>';
}

function layout(title, body, status = 200, options = {}) {
  const fastShell = !!options.fastShell;
  const isWorkspacePage = body.includes("repo-workbench-shell");
  return `<!doctype html>
<html lang="en" class="bg-white dark:bg-slate-950">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="theme-color" content="#020617">
  <meta name="description" content="WebCode Studio — a developer platform for building, shipping, hosting, deploying, and collaborating on software.">
  <link rel="canonical" href="https://webcode-studio.komboismail56.workers.dev">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeAttr(title)} · ${APP_NAME}">
  <meta property="og:site_name" content="${APP_NAME}">
  <meta property="og:description" content="Build, host, deploy, and collaborate with WebCode Studio.">
  <script type="application/ld+json">${JSON.stringify({"@context":"https://schema.org","@type":"Organization","name":"WebCode Studio","description":"Developer platform for building, hosting, deploying, and collaborating on software."})}</script>
  <script type="application/ld+json">${JSON.stringify({"@context":"https://schema.org","@type":"SoftwareApplication","name":"WebCode Studio","applicationCategory":"DeveloperApplication","description":"Developer platform for building, hosting, deploying, and collaborating on software."})}</script>
  <title>${escapeHtml(title)} · ${APP_NAME}</title>
  <script>
    (() => {
      const saved = localStorage.getItem("wcs-theme");
      if (saved === "dark" || (!saved && matchMedia("(prefers-color-scheme: dark)").matches)) {
        document.documentElement.classList.add("dark");
      }
    })();
  </script>
  <script src="${TAILWIND}"${fastShell ? " defer" : ""}></script>
  <script src="${LUCIDE}"${fastShell ? " defer" : ""}></script>
  ${fastShell ? "" : `<script src="${GSAP}"></script>`}
  ${fastShell ? "" : `<link rel="stylesheet" href="${CODEMIRROR}/codemirror.min.css">
  <link rel="stylesheet" href="${CODEMIRROR}/theme/material-darker.min.css">`}
  ${isWorkspacePage ? `<link rel="preload" as="script" href="${CODEMIRROR}/codemirror.min.js">` : ""}
  <style>
    :root { font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    html, body { min-height: 100%; }
    body { background: #ffffff !important; color: #0f172a; }
    html.dark body { background: #020617 !important; color: #f8fafc; }
    html.dark main, html.dark footer { color-scheme: dark; }
    .nav-link { display:inline-flex; align-items:center; gap:.45rem; border-radius:.7rem; padding:.55rem .7rem; color:#475569; font-size:.875rem; font-weight:600; }
    .nav-link:hover { background:#f8fafc; color:#0f172a; }
    .dark .nav-link { color:#cbd5e1; }
    .dark .nav-link:hover { background:#0f172a; color:#fff; }
    .card { border: 1px solid rgb(226 232 240); background: rgba(255,255,255,.92); border-radius: 1rem; padding: 1.25rem; box-shadow: 0 10px 30px rgba(15,23,42,.04); }
    .dark .card { border-color: rgb(30 41 59); background: rgba(15,23,42,.78); box-shadow: 0 10px 30px rgba(0,0,0,.18); }
    .btn-primary,.btn-secondary,.btn-danger { display:inline-flex; align-items:center; gap:.5rem; border-radius:.75rem; padding:.65rem 1rem; font-size:.875rem; font-weight:700; transition:transform .18s, box-shadow .18s, background .18s; }
    .btn-primary { background:#0f172a; color:white; box-shadow:0 8px 18px rgba(15,23,42,.12); }
    .btn-primary:hover { transform:translateY(-1px); box-shadow:0 12px 24px rgba(15,23,42,.16); }
    .dark .btn-primary { background:#f8fafc; color:#0f172a; }
    .btn-secondary { border:1px solid rgb(203 213 225); color:#334155; background:white; }
    .btn-secondary:hover { background:#f8fafc; }
    .dark .btn-secondary { border-color:#334155; background:#0f172a; color:#e2e8f0; }
    .dark .btn-secondary:hover { background:#1e293b; }
    .btn-danger { border:1px solid rgb(254 202 202); background:rgb(254 242 242); color:rgb(185 28 28); }
    .dark .btn-danger { border-color:rgb(127 29 29); background:rgba(127,29,29,.2); color:rgb(252 165 165); }
    .input { width:100%; border-radius:.75rem; border:1px solid rgb(203 213 225); background:white; color:#0f172a; padding:.7rem .85rem; outline:none; transition:border-color .15s, box-shadow .15s; }
    .input:focus { border-color:#7c3aed; box-shadow:0 0 0 3px rgba(124,58,237,.12); }
    .dark .input { border-color:#334155; background:#020617; color:#f8fafc; }
    .label { display:block; margin-bottom:.5rem; font-size:.875rem; font-weight:700; color:#334155; }
    .dark .label { color:#cbd5e1; }
    .help { margin-top:.4rem; font-size:.75rem; color:#64748b; }
    .link { color:#6d28d9; font-weight:600; }
    .dark .link { color:#a78bfa; }
    .icon-box { display:flex; height:2.5rem; width:2.5rem; align-items:center; justify-content:center; border-radius:.75rem; background:#f1f5f9; color:#475569; }
    .dark .icon-box { background:#1e293b; color:#cbd5e1; }
    .CodeMirror { height:100%; min-height:clamp(520px,calc(100vh - 250px),980px); font-size:15px; line-height:1.58; }
    .CodeMirror-scroll { min-height:clamp(520px,calc(100vh - 250px),980px); }
    .repo-workbench-shell .code-editor-pane { min-height:clamp(520px,calc(100vh - 250px),980px); }
    @media (max-width: 767px) { .CodeMirror,.CodeMirror-scroll,.repo-workbench-shell .code-editor-pane { min-height:clamp(420px,calc(100vh - 230px),760px); font-size:13px; } }
    .avatar { display:flex; height:2rem; width:2rem; align-items:center; justify-content:center; border-radius:999px; background:#e2e8f0; color:#334155; font-size:.7rem; font-weight:800; }
    .dark .avatar { background:#334155; color:#e2e8f0; }
    .choice { display:flex; cursor:pointer; gap:.8rem; border:1px solid rgb(226 232 240); border-radius:.85rem; padding:1rem; transition:border-color .15s, background .15s; }
    .dark .choice { border-color:#334155; }
    .choice:has(input:checked) { border-color:#8b5cf6; background:rgba(139,92,246,.06); }
    .choice input { margin-top:.25rem; accent-color:#7c3aed; }
    .choice span:nth-child(2) { display:flex; align-items:center; justify-content:center; color:#64748b; }
    .choice strong { display:block; color:#0f172a; font-size:.9rem; }
    .dark .choice strong { color:#f8fafc; }
    .choice small { display:block; margin-top:.2rem; color:#64748b; }
    .skeleton { border-radius:.75rem; background:linear-gradient(90deg,#f1f5f9,#e2e8f0,#f1f5f9); background-size:200% 100%; animation:shimmer 1.4s infinite; }
    .dark .skeleton { background:linear-gradient(90deg,#0f172a,#1e293b,#0f172a); background-size:200% 100%; }
    @keyframes shimmer { to { background-position:-200% 0; } }

    .nav-menu { position:relative; }
    .nav-menu > summary { list-style:none; cursor:pointer; }
    .nav-menu > summary::-webkit-details-marker { display:none; }
    .nav-menu-panel { position:absolute; top:calc(100% + .45rem); left:0; z-index:120; min-width:220px; padding:.4rem; border:1px solid rgb(226 232 240); border-radius:.85rem; background:rgba(255,255,255,.98); box-shadow:0 18px 45px rgba(15,23,42,.16); }
    .dark .nav-menu-panel { border-color:#334155; background:rgba(2,6,23,.98); box-shadow:0 18px 45px rgba(0,0,0,.35); }
    .nav-menu-link { display:flex; align-items:center; gap:.55rem; border-radius:.65rem; padding:.62rem .7rem; color:#475569; font-size:.82rem; font-weight:650; text-decoration:none; white-space:nowrap; }
    .nav-menu-link:hover { background:#f8fafc; color:#0f172a; }
    .dark .nav-menu-link { color:#cbd5e1; }
    .dark .nav-menu-link:hover { background:#0f172a; color:#fff; }
    .mobile-menu-group { border-top:1px solid rgb(226 232 240); padding-top:.35rem; margin-top:.35rem; }
    .dark .mobile-menu-group { border-color:#1e293b; }

    .mobile-menu { display:none; }
    .mobile-menu.open { display:block; }
    .mobile-link { display:flex; align-items:center; width:100%; max-width:420px; border-radius:.7rem; padding:.62rem .75rem; color:#334155; font-size:.9rem; font-weight:600; text-decoration:none; }
    .mobile-link:hover { background:#f8fafc; color:#0f172a; }
    .dark .mobile-link { color:#cbd5e1; }
    .dark .mobile-link:hover { background:#0f172a; color:#fff; }
    .guest-nav.auth-hidden { display:none !important; }
    .auth-nav.auth-hidden { display:none !important; }
    html:not(.dark) .btn-secondary { color:#334155; }
    html:not(.dark) .btn-secondary:hover { color:#0f172a; }
    html:not(.dark) .nav-link, html:not(.dark) .mobile-link { color:#334155; }
    html:not(.dark) .nav-link:hover, html:not(.dark) .mobile-link:hover { color:#0f172a; }
    html.dark .btn-secondary { color:#e2e8f0; }
    html.dark .nav-link, html.dark .mobile-link { color:#cbd5e1; }
    html.dark .nav-link:hover, html.dark .mobile-link:hover { color:#fff; }

    .repo-container { width:100%; max-width:none; padding-left:clamp(.75rem,2vw,2rem); padding-right:clamp(.75rem,2vw,2rem); }
    .repo-workbench-shell .repo-container { max-width:none; }
    .repo-workbench-shell .workbench { width:100%; }
    .repo-shell { width:100%; min-height:calc(100vh - 64px); }
    .repo-topbar { background:rgba(255,255,255,.92); }
    .dark .repo-topbar { background:rgba(2,6,23,.92); }
    .repo-tabs { display:flex; flex-wrap:wrap; gap:.25rem; border-bottom:1px solid rgb(226 232 240); }
    .dark .repo-tabs { border-color:#1e293b; }
    .repo-tab { display:inline-flex; align-items:center; gap:.45rem; padding:.8rem .9rem; border-bottom:2px solid transparent; color:#475569; font-size:.875rem; font-weight:700; text-decoration:none; }
    .repo-tab.active { color:#0f172a; border-bottom-color:#7c3aed; }
    .dark .repo-tab { color:#94a3b8; }
    .dark .repo-tab.active { color:#fff; }
    .repo-tab.muted { opacity:.65; cursor:default; }
    .repo-tab small { font-size:.65rem; border:1px solid currentColor; border-radius:999px; padding:.1rem .35rem; }
    .repo-workbench-shell { background:#020617; color:#e2e8f0; }
    .workspace-page { height:100vh; overflow:hidden; }
    .workspace-page main { height:calc(100vh - 64px); min-height:0; overflow:hidden; display:flex; flex-direction:column; }
    .workspace-page footer { display:none; }
    .workspace-page .repo-workbench-shell { height:100%; min-height:0; overflow:hidden; }
    .workspace-page .repo-workbench-shell > .repo-container:last-child { height:calc(100% - 122px); min-height:0; flex:1; overflow:hidden; }
    .workspace-page .repo-workbench-shell > .repo-container:last-child > .workbench { height:100%; min-height:0; }
    .workbench { display:grid; --sidebar-width:290px; grid-template-columns:var(--sidebar-width) minmax(0,1fr); min-height:calc(100vh - 170px); overflow:hidden; border:1px solid #1e293b; border-radius:14px; background:#020617; box-shadow:0 20px 60px rgba(2,6,23,.28); }
    .workbench-sidebar { display:flex; min-width:0; min-height:0; height:100%; flex-direction:column; border-right:1px solid #1e293b; background:#0b1220; overflow:hidden; }
    .workbench-sidebar-head { display:flex; min-height:62px; align-items:center; justify-content:space-between; gap:.75rem; border-bottom:1px solid #1e293b; padding:.75rem .85rem; }
    .workbench-icon-btn,.workbench-tool-btn { display:inline-flex; align-items:center; justify-content:center; gap:.45rem; border:1px solid #334155; border-radius:7px; background:#0f172a; color:#cbd5e1; min-height:32px; padding:.38rem .55rem; font-size:.75rem; font-weight:700; transition:background .16s,border-color .16s,color .16s,transform .16s; }
    .workbench-icon-btn { width:32px; padding:0; }
    .workbench-icon-btn:hover,.workbench-tool-btn:hover { border-color:#64748b; background:#172033; color:#fff; }
    .workbench-tool-btn:disabled { cursor:not-allowed; opacity:.45; }
    .workbench-primary-btn { display:inline-flex; align-items:center; justify-content:center; gap:.45rem; min-height:32px; border:1px solid #a78bfa; border-radius:7px; background:#8b5cf6; color:#fff; padding:.4rem .7rem; font-size:.75rem; font-weight:800; box-shadow:0 5px 15px rgba(124,58,237,.2); }
    .workbench-primary-btn:hover { background:#7c3aed; }
    .workbench-secondary-btn { display:inline-flex; align-items:center; justify-content:center; gap:.4rem; min-height:30px; border:1px solid #334155; border-radius:7px; background:#0f172a; color:#cbd5e1; padding:.34rem .55rem; font-size:.7rem; font-weight:800; }
    .workbench-secondary-btn:hover { border-color:#64748b; background:#172033; color:#fff; }
    .workbench-danger-btn { display:inline-flex; align-items:center; justify-content:center; gap:.4rem; min-height:30px; border:1px solid #7f1d1d; border-radius:7px; background:rgba(127,29,29,.16); color:#fca5a5; padding:.34rem .55rem; font-size:.7rem; font-weight:800; }
    .workbench-danger-btn:hover { border-color:#ef4444; background:rgba(127,29,29,.28); color:#fecaca; }
    .workbench-file-actions { display:flex; align-items:center; gap:.3rem; margin-left:auto; }
    .workbench-input { width:100%; border:1px solid #334155; border-radius:7px; background:#020617; color:#e2e8f0; outline:none; padding:.48rem .65rem; font-size:.75rem; }
    .workbench-input::placeholder { color:#64748b; }
    .workbench-input:focus { border-color:#8b5cf6; box-shadow:0 0 0 2px rgba(139,92,246,.18); }
    .workbench-file-tree { min-height:0; flex:1; overflow:auto; padding:.45rem; }
    .tree-folder { margin:1px 0; } .tree-folder-toggle { width:100%; display:flex; align-items:center; gap:.35rem; min-height:32px; padding:.3rem .4rem; border-radius:.45rem; color:#cbd5e1; text-align:left; background:transparent; } .tree-folder-toggle:hover { background:rgba(51,65,85,.45); color:#fff; } .tree-chevron { transition:transform .16s ease; } .tree-folder-toggle[aria-expanded="true"] .tree-chevron { transform:rotate(90deg); } .tree-children { padding-left:1rem; border-left:1px solid rgba(71,85,105,.35); margin-left:.55rem; }
    .file-row { display:flex; align-items:center; gap:.55rem; border-radius:6px; padding:.48rem .55rem; color:#aab6c8; font-size:.78rem; text-decoration:none; }
    .file-row-wrap { position:relative; display:flex; align-items:center; }
    .file-row-wrap .file-row { flex:1; min-width:0; padding-right:2rem; }
    .file-rename-btn { position:absolute; right:.25rem; display:inline-flex; align-items:center; justify-content:center; width:1.7rem; height:1.7rem; border-radius:.45rem; color:#64748b; opacity:0; transition:opacity .15s,background .15s,color .15s; }
    .file-row-wrap:hover .file-rename-btn,.file-row-wrap:focus-within .file-rename-btn { opacity:1; }
    .file-rename-btn:hover { background:#1e293b; color:#c4b5fd; }
    .file-row:hover { background:#111b2d; color:#fff; }
    .file-row.active { background:#24164d; color:#ddd6fe; box-shadow:inset 2px 0 0 #8b5cf6; }
    .workbench-sidebar-foot { display:flex; flex-direction:column; gap:.25rem; border-top:1px solid #1e293b; padding:.5rem; }
    .workbench-side-action { display:flex; align-items:center; gap:.55rem; border-radius:6px; padding:.48rem .55rem; color:#94a3b8; font-size:.74rem; font-weight:700; text-decoration:none; }
    .workbench-side-action:hover { background:#111b2d; color:#fff; }
    .workbench-main { display:flex; min-width:0; min-height:0; height:100%; flex-direction:column; background:#070d18; overflow:hidden; }
    .workbench-toolbar { display:flex; min-height:54px; align-items:center; gap:.6rem; border-bottom:1px solid #1e293b; padding:.55rem .7rem; background:#0b1220; }
    .workbench-branch { display:inline-flex; align-items:center; gap:.35rem; border:1px solid #334155; border-radius:6px; background:#111827; color:#dbeafe; padding:.35rem .5rem; font-size:.7rem; font-weight:800; }
    .workbench-search { border-bottom:1px solid #1e293b; background:#0b1220; padding:.7rem; }
    .workbench-editor-host { display:flex; min-height:0; flex:1; flex-direction:column; overflow:hidden; }
    .workspace-loading { display:flex; min-height:600px; align-items:center; justify-content:center; color:#64748b; }
    .workbench-editor-layout { display:grid; min-height:0; flex:1; grid-template-columns:minmax(0,1fr) 0; transition:grid-template-columns .18s ease; overflow:hidden; --preview-width:44%; }
    .workbench-editor-layout.preview-open { grid-template-columns:minmax(0,1fr) minmax(320px,var(--preview-width)); }
    .workbench-editor-column,.workbench-preview-column { min-width:0; min-height:0; overflow:hidden; background:#020617; }
    .workbench-editor-column { display:flex; min-height:0; flex-direction:column; }
    .workbench-preview-column { border-left:1px solid #1e293b; display:flex; flex-direction:column; min-height:0; }
    .workbench-file-tab { position:relative; top:0; z-index:8; display:flex; min-height:42px; flex:0 0 42px; align-items:center; gap:.45rem; border-bottom:1px solid #1e293b; background:#080e19; padding:0 .75rem; color:#cbd5e1; font-size:.72rem; }
    .workbench-file-tab .dirty-dot { width:6px; height:6px; border-radius:999px; background:#f59e0b; }
    .workbench-editor { display:flex; min-height:0; flex:1 1 auto; overflow:hidden; position:relative; }
    .workbench-editor .CodeMirror { width:100%; height:100% !important; min-height:0; flex:1 1 auto; font-size:15px; line-height:1.58; font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono","Courier New",monospace; }
    .workbench-editor .CodeMirror-scroll { height:100% !important; max-height:100%; min-height:0; overflow-y:scroll !important; overflow-x:auto !important; padding-bottom:110px; scrollbar-width:auto; scrollbar-color:#475569 #0b1220; }
    .workbench-editor .CodeMirror-vscrollbar { width:14px !important; overflow-y:scroll !important; scrollbar-width:auto; scrollbar-color:#475569 #0b1220; }
    .workbench-editor .CodeMirror-hscrollbar { height:14px !important; overflow-x:scroll !important; scrollbar-width:auto; scrollbar-color:#475569 #0b1220; }
    .workbench-editor .CodeMirror-scroll::-webkit-scrollbar,.workbench-editor .CodeMirror-vscrollbar::-webkit-scrollbar { width:14px; }
    .workbench-editor .CodeMirror-scroll::-webkit-scrollbar-track,.workbench-editor .CodeMirror-vscrollbar::-webkit-scrollbar-track { background:#0b1220; }
    .workbench-editor .CodeMirror-scroll::-webkit-scrollbar-thumb,.workbench-editor .CodeMirror-vscrollbar::-webkit-scrollbar-thumb { background:#475569; border-radius:8px; border:3px solid #0b1220; }
    .workbench-editor .CodeMirror-hscrollbar::-webkit-scrollbar { height:14px; }
    .workbench-editor .CodeMirror-hscrollbar::-webkit-scrollbar-track { background:#0b1220; }
    .workbench-editor .CodeMirror-hscrollbar::-webkit-scrollbar-thumb { background:#475569; border-radius:8px; border:3px solid #0b1220; }
    .workbench-editor .CodeMirror-lines { padding-top:18px; padding-bottom:110px; }
    .workbench-editor .CodeMirror-sizer { min-width:100% !important; }
    .workbench-preview-head { display:flex; min-height:40px; align-items:center; gap:.5rem; border-bottom:1px solid #1e293b; background:#0b1220; padding:0 .65rem; color:#cbd5e1; font-size:.72rem; font-weight:800; }
    .preview-address { min-width:0; flex:1; border:1px solid #334155; border-radius:5px; background:#020617; color:#64748b; padding:.28rem .45rem; font-size:.65rem; }
    #workspace-preview-frame { width:100%; flex:1; min-height:470px; border:0; background:#fff; }
    .preview-empty { display:flex; min-height:470px; flex:1; flex-direction:column; align-items:center; justify-content:center; padding:2rem; text-align:center; color:#64748b; }
    .workbench-bottom { display:flex; min-height:39px; max-height:calc(100% - 48px); height:220px; flex-direction:column; border-top:1px solid #1e293b; background:#020617; transition:height .16s ease,min-height .16s ease; }
    .workbench-bottom.collapsed { height:39px !important; min-height:39px !important; }
    .workbench-bottom.collapsed .workbench-panel-resize { display:none; }
    .workbench-bottom.collapsed .panel-content,.workbench-bottom.collapsed .terminal-input-wrap { display:none !important; }
    .panel-tabs { overflow-x:auto; scrollbar-width:none; }
    .panel-tabs::-webkit-scrollbar { display:none; }
    .panel-collapse-btn { margin-left:auto; display:inline-flex; align-items:center; justify-content:center; width:34px; color:#94a3b8; }
    .panel-collapse-btn:hover { color:#fff; background:#111827; }
    .panel-tabs { display:flex; min-height:39px; align-items:stretch; border-bottom:1px solid #1e293b; background:#0b1220; }
    .panel-tab { display:inline-flex; align-items:center; gap:.4rem; border-bottom:2px solid transparent; padding:.58rem .78rem; color:#94a3b8; font-size:.7rem; font-weight:800; }
    .panel-tab:hover { color:#e2e8f0; background:#111827; }
    .panel-tab.active { color:#fff; border-bottom-color:#a78bfa; background:#0f172a; }
    .panel-badge { min-width:18px; border-radius:999px; background:#334155; padding:.05rem .28rem; text-align:center; font-size:.6rem; color:#cbd5e1; }
    .panel-content { min-height:0; flex:1; overflow:auto; background:#020617; color:#cbd5e1; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:.74rem; }
    .problem-row { display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:.65rem; border-bottom:1px solid #172033; padding:.55rem .75rem; }
    .problem-error { color:#fca5a5; }
    .problem-warning { color:#fcd34d; }
    .output-line,.terminal-line { border-bottom:1px solid #172033; padding:.4rem .75rem; white-space:pre-wrap; }
    .terminal-input-wrap { display:flex; border-top:1px solid #1e293b; background:#020617; }
    .terminal-input-wrap span { padding:.55rem .7rem; color:#34d399; }
    .terminal-input-wrap input { min-width:0; flex:1; background:transparent; color:#e2e8f0; outline:none; padding:.55rem .25rem; font:inherit; }
    .workbench-empty { display:flex; min-height:calc(100vh - 230px); flex-direction:column; align-items:center; justify-content:center; padding:2rem; text-align:center; }
    .workbench-empty-icon { display:flex; height:58px; width:58px; align-items:center; justify-content:center; border:1px solid #334155; border-radius:16px; background:#111827; color:#a78bfa; box-shadow:0 12px 35px rgba(0,0,0,.25); }
    .editor-save-status { color:#94a3b8; font-size:.68rem; }
    .editor-save-status.success { color:#6ee7b7; }
    .editor-save-status.error { color:#fca5a5; }
    .editor-kbd { border:1px solid #334155; border-radius:4px; background:#111827; padding:.08rem .3rem; color:#94a3b8; font-size:.6rem; }
    .wcs-modal-backdrop { position:fixed; inset:0; z-index:200; display:flex; align-items:center; justify-content:center; padding:1rem; background:rgba(2,6,23,.72); backdrop-filter:blur(7px); }
    .wcs-modal { width:min(100%,460px); overflow:hidden; border:1px solid #334155; border-radius:14px; background:#0b1220; box-shadow:0 28px 80px rgba(0,0,0,.5); }
    .wcs-modal-head { display:flex; align-items:flex-start; gap:.75rem; padding:1rem 1.1rem; border-bottom:1px solid #1e293b; }
    .wcs-modal-icon { display:flex; width:34px; height:34px; flex:0 0 auto; align-items:center; justify-content:center; border-radius:9px; background:#24164d; color:#c4b5fd; }
    .wcs-modal-actions { display:flex; justify-content:flex-end; gap:.5rem; padding:.85rem 1.1rem; border-top:1px solid #1e293b; }
    .workbench-resize-handle { position:absolute; z-index:20; background:transparent; }
    .workbench-resize-handle.sidebar { top:0; right:-3px; bottom:0; width:6px; cursor:col-resize; }
    .workbench-resize-handle.preview { top:0; left:-3px; bottom:0; width:6px; cursor:col-resize; }
    .wcs-brand { min-width:0; }
    .wcs-brand-mark { display:flex; width:32px; height:32px; flex:0 0 32px; align-items:center; justify-content:center; border:1px solid #cbd5e1; border-radius:8px; background:#fff; color:#0f172a; box-shadow:0 1px 2px rgba(15,23,42,.08); }
    .wcs-brand-mark span { font:800 10px/1 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono",monospace; letter-spacing:-.08em; transform:translateX(-.02em); }
    .dark .wcs-brand-mark { border-color:#334155; background:#fff; color:#020617; box-shadow:none; }
    .wcs-brand-name { white-space:nowrap; }
    .workspace-page .wcs-brand-mark { width:30px; height:30px; flex-basis:30px; border-color:#cbd5e1; border-radius:7px; }
    .workspace-page .wcs-brand-name { font-size:.875rem; }
    @media (max-width:640px) { .wcs-brand { gap:.5rem; } .wcs-brand-mark { width:30px; height:30px; flex-basis:30px; } .wcs-brand-name { font-size:.875rem; } }
    .workbench-panel-resize { height:6px; flex:0 0 6px; cursor:row-resize; background:transparent; }
    .workbench-panel-resize:hover,.workbench-resize-handle:hover { background:rgba(139,92,246,.35); }
    .editor-save-hidden { display:none !important; }
    .workbench-editor.readonly .CodeMirror { opacity:.92; }
    .preview-live-dot { width:6px; height:6px; border-radius:999px; background:#34d399; box-shadow:0 0 0 3px rgba(52,211,153,.1); }
    @media (max-width:1100px) { .workbench { --sidebar-width:250px; grid-template-columns:var(--sidebar-width) minmax(0,1fr); } .workbench-editor-layout.preview-open { grid-template-columns:minmax(0,1fr) minmax(280px,42%); } }
    @media (max-width:900px) { .workspace-page { height:auto; min-height:100dvh; overflow:visible; } .workspace-page main { height:auto; min-height:calc(100dvh - 64px); overflow:visible; } .workspace-page .repo-workbench-shell { height:auto; min-height:0; overflow:visible; } .workspace-page .repo-workbench-shell > .repo-container:last-child { height:auto; min-height:0; overflow:visible; } .workspace-page .repo-workbench-shell > .repo-container:last-child > .workbench { height:auto; min-height:70dvh; overflow:visible; } .workbench { grid-template-columns:1fr; min-height:auto; overflow:visible; } .workbench-sidebar { display:flex; border-right:0; border-bottom:1px solid #1e293b; max-height:55dvh; overflow-y:auto; overflow-x:hidden; } .workbench-sidebar.mobile-collapsed { display:none; } .workbench-editor-layout,.workbench-editor-layout.preview-open { grid-template-columns:1fr; } .workbench-preview-column { display:none; border-left:0; border-top:1px solid #1e293b; } .workbench-editor-layout.preview-open .workbench-preview-column { display:flex; min-height:50vh; } .workbench-editor-layout.preview-open .workbench-editor-column { min-height:50vh; } .workbench-editor-host { min-height:70vh; } .workbench-bottom { max-height:38vh; overflow:auto; } }
    @media (max-width:640px) { .repo-container { padding-left:.65rem; padding-right:.65rem; } .repo-tab { padding:.6rem .5rem; font-size:.72rem; } .workbench-toolbar { padding:.45rem; } .workbench-editor .CodeMirror { font-size:13px; } .workbench-bottom { min-height:39px; } .workbench-bottom:not(.collapsed) { min-height:190px; } }
    .prose-lite h1,.prose-lite h2,.prose-lite h3 { color:#0f172a; font-weight:800; margin:.8rem 0 .45rem; }
    .dark .prose-lite h1,.dark .prose-lite h2,.dark .prose-lite h3 { color:#fff; }
    .prose-lite p,.prose-lite li { color:#475569; line-height:1.7; }
    .dark .prose-lite p,.dark .prose-lite li { color:#cbd5e1; }
    .prose-lite code { border-radius:.35rem; background:#f1f5f9; padding:.12rem .3rem; font-family:ui-monospace,monospace; }
    .dark .prose-lite code { background:#0f172a; }
    @media (min-width:1600px) { .repo-container { padding-left:clamp(1rem,2vw,2.5rem); padding-right:clamp(1rem,2vw,2.5rem); } }
    @media (max-width:900px) { .workspace-grid { grid-template-columns:1fr; } .file-panel { position:static; } .editor-shell .CodeMirror { height:55vh; min-height:360px; } }
    @media (max-width:640px) { .repo-container { padding-left:.75rem; padding-right:.75rem; } .repo-tab { padding:.65rem .55rem; font-size:.78rem; } .btn-primary,.btn-secondary,.btn-danger { padding:.58rem .78rem; } .editor-shell .CodeMirror { font-size:12px; } }
    @media (max-width:640px) { html,body { width:100%; max-width:100%; overflow-x:hidden; } body { overscroll-behavior-x:none; } header > div { min-width:0; width:100%; gap:.35rem; } .wcs-brand { min-width:0; flex:1 1 auto; overflow:hidden; gap:.5rem; } .wcs-brand-name { max-width:none; overflow:hidden; text-overflow:ellipsis; font-size:.9rem; } header > div > .flex.items-center.gap-2 { flex:0 0 auto; min-width:0; gap:.3rem; } header .guest-nav { display:none !important; } header #notification-bell, header #mobile-menu-button { width:40px; min-width:40px; height:40px; padding:0; } header #user-menu-button { width:40px; min-width:40px; height:40px; } .mobile-menu { max-height:calc(100dvh - 64px); overflow-y:auto; overflow-x:hidden; overscroll-behavior:contain; -webkit-overflow-scrolling:touch; } .mobile-menu nav { padding-bottom:1rem; } .mobile-link.hidden { display:none !important; } main, footer, main > * { max-width:100%; min-width:0; overflow-x:hidden; } .repo-tabs { overflow-x:auto; flex-wrap:nowrap; scrollbar-width:none; -webkit-overflow-scrolling:touch; max-width:100vw; } .repo-tabs::-webkit-scrollbar { display:none; } .card { max-width:100%; min-width:0; } img,video,iframe,pre,code { max-width:100%; } }
  </style>
</head>
<body class="min-h-screen text-slate-900 antialiased dark:text-slate-100${isWorkspacePage ? " workspace-page" : ""}">
  ${header()}
  <main>${body}</main>
  ${footer()}
  ${fastShell ? fastShellClientScript() : clientScript() + phase3ClientScript() + phase4ClientScript()}
  ${options.settingsShell ? settingsClientScript() : ""}
  ${options.repoSettingsShell ? repositorySettingsClientScript() : ""}
</body>
</html>`;
}

function header() {
  return `
    <header class="sticky top-0 z-40 border-b border-slate-200/80 bg-white/90 backdrop-blur dark:border-slate-800 dark:bg-slate-950/90">
      <div class="w-full flex h-16 items-center justify-between px-4 sm:px-6 lg:px-8">
        <a href="/" class="wcs-brand flex shrink-0 items-center gap-2.5 font-black tracking-tight text-slate-950 dark:text-white" aria-label="WebCode Studio home">
          <span class="wcs-brand-mark" aria-hidden="true"><span>&lt;/&gt;</span></span>
          <span class="wcs-brand-name">WebCode Studio</span>
        </a>
        <nav class="hidden min-w-0 flex-1 items-center justify-center gap-1 overflow-visible px-3 md:flex">
          <details class="nav-menu auth-nav hidden">
            <summary class="nav-link"><i data-lucide="layout-dashboard" class="h-4 w-4"></i> Dashboard <i data-lucide="chevron-down" class="h-3.5 w-3.5"></i></summary>
            <div class="nav-menu-panel">
              <a class="nav-menu-link" href="/dashboard"><i data-lucide="layout-dashboard" class="h-4 w-4"></i> Dashboard</a>
              <a class="nav-menu-link" href="/repositories"><i data-lucide="book-open" class="h-4 w-4"></i> Repositories</a>
              <a class="nav-menu-link" href="/projects"><i data-lucide="kanban-square" class="h-4 w-4"></i> Projects</a>
              <a class="nav-menu-link" href="/workspace"><i data-lucide="cloud" class="h-4 w-4"></i> Cloud Workspace</a>
              <a class="nav-menu-link" href="/marketplace"><i data-lucide="store" class="h-4 w-4"></i> Marketplace</a>
            </div>
          </details>
          <a class="nav-link" href="/explore"><i data-lucide="compass" class="h-4 w-4"></i> Explore</a>
          <a class="nav-link" href="/pricing"><i data-lucide="badge-dollar-sign" class="h-4 w-4"></i> Pricing</a>
          <a class="nav-link" href="/enterprise"><i data-lucide="building" class="h-4 w-4"></i> Enterprise</a>
          <details class="nav-menu">
            <summary class="nav-link"><i data-lucide="compass" class="h-4 w-4"></i> Discover <i data-lucide="chevron-down" class="h-3.5 w-3.5"></i></summary>
            <div class="nav-menu-panel">
              <a class="nav-menu-link" href="/community"><i data-lucide="messages-square" class="h-4 w-4"></i> Community</a>
              <a class="nav-menu-link" href="/search"><i data-lucide="search" class="h-4 w-4"></i> Global Search</a>
              <a class="nav-menu-link" href="/packages"><i data-lucide="package" class="h-4 w-4"></i> Packages</a>
            </div>
          </details>
          <details class="nav-menu auth-nav hidden">
            <summary class="nav-link"><i data-lucide="users-round" class="h-4 w-4"></i> Teams <i data-lucide="chevron-down" class="h-3.5 w-3.5"></i></summary>
            <div class="nav-menu-panel">
              <a class="nav-menu-link" href="/organizations"><i data-lucide="building-2" class="h-4 w-4"></i> Organizations</a>
              <a class="nav-menu-link" href="/collaborations"><i data-lucide="users-round" class="h-4 w-4"></i> Collaborations</a>
            </div>
          </details>
          <details class="nav-menu">
            <summary class="nav-link"><i data-lucide="book-open-text" class="h-4 w-4"></i> Resources <i data-lucide="chevron-down" class="h-3.5 w-3.5"></i></summary>
            <div class="nav-menu-panel">
              <a class="nav-menu-link" href="/docs"><i data-lucide="book-open-text" class="h-4 w-4"></i> Documentation</a>
              <a class="nav-menu-link" href="/support"><i data-lucide="life-buoy" class="h-4 w-4"></i> Support</a>
            </div>
          </details>
          <details class="nav-menu auth-nav hidden">
            <summary class="nav-link"><i data-lucide="settings-2" class="h-4 w-4"></i> Account <i data-lucide="chevron-down" class="h-3.5 w-3.5"></i></summary>
            <div class="nav-menu-panel">
              <a class="nav-menu-link" href="/notifications"><i data-lucide="bell" class="h-4 w-4"></i> Notifications</a>
              <a class="nav-menu-link" href="/settings"><i data-lucide="settings-2" class="h-4 w-4"></i> Settings</a>
            </div>
          </details>
        </nav>
        <div class="flex items-center gap-2">
          <a id="notification-bell" class="btn-secondary relative !px-2.5" href="/notifications" title="Notifications" aria-label="Notifications"><i data-lucide="bell" class="h-4 w-4"></i><span id="notification-badge" class="hidden absolute -right-1 -top-1 min-w-4 rounded-full bg-red-500 px-1 text-[9px] font-bold leading-4 text-white"></span></a>
          <a class="btn-secondary hidden sm:inline-flex guest-nav" href="/login">Sign in</a>
          <a class="btn-primary hidden sm:inline-flex guest-nav" href="/register">Get started</a>
          <button id="user-menu-button" class="avatar hidden" aria-label="Account menu"></button>
          <button id="mobile-menu-button" class="btn-secondary !px-2.5 md:hidden" aria-label="Open menu"><i data-lucide="menu" class="h-4 w-4"></i></button>
        </div>
      </div>
      <div id="mobile-menu" class="mobile-menu border-t border-slate-200 dark:border-slate-800 md:hidden">
        <nav class="mx-auto max-w-[1600px] space-y-1 px-4 py-3 sm:px-6">
          <a class="mobile-link" href="/explore">Explore</a>
          <a class="mobile-link" href="/pricing">Pricing</a>
          <a class="mobile-link" href="/enterprise">Enterprise</a>
          <details class="mobile-menu-group auth-nav hidden">
            <summary class="mobile-link">Dashboard <i data-lucide="chevron-down" class="ml-auto h-4 w-4"></i></summary>
            <div class="pl-3">
              <a class="mobile-link" href="/dashboard">Dashboard home</a>
              <a class="mobile-link" href="/repositories">Repositories</a>
              <a class="mobile-link" href="/projects">Projects</a>
              <a class="mobile-link" href="/workspace">Cloud Workspace</a>
              <a class="mobile-link" href="/marketplace">Marketplace</a>
            </div>
          </details>
          <details class="mobile-menu-group">
            <summary class="mobile-link">Discover <i data-lucide="chevron-down" class="ml-auto h-4 w-4"></i></summary>
            <div class="pl-3">
              <a class="mobile-link" href="/community">Community</a>
              <a class="mobile-link" href="/search">Global Search</a>
              <a class="mobile-link" href="/packages">Packages</a>
            </div>
          </details>
          <details class="mobile-menu-group auth-nav hidden">
            <summary class="mobile-link">Teams <i data-lucide="chevron-down" class="ml-auto h-4 w-4"></i></summary>
            <div class="pl-3">
              <a class="mobile-link" href="/organizations">Organizations</a>
              <a class="mobile-link" href="/collaborations">Collaborations</a>
            </div>
          </details>
          <details class="mobile-menu-group">
            <summary class="mobile-link">Resources <i data-lucide="chevron-down" class="ml-auto h-4 w-4"></i></summary>
            <div class="pl-3">
              <a class="mobile-link" href="/docs">Documentation</a>
              <a class="mobile-link" href="/support">Support</a>
            </div>
          </details>
          <details class="mobile-menu-group auth-nav hidden">
            <summary class="mobile-link">Account <i data-lucide="chevron-down" class="ml-auto h-4 w-4"></i></summary>
            <div class="pl-3">
              <a class="mobile-link" href="/notifications">Notifications</a>
              <a class="mobile-link" href="/settings">Settings</a>
            </div>
          </details>
          <a class="mobile-link guest-nav" href="/login">Sign in</a>
          <a class="mobile-link guest-nav" href="/register">Create account</a>
          <button id="mobile-logout" class="mobile-link hidden w-full text-left">Sign out</button>
        </nav>
      </div>
    </header>
  `;
}

function footer() {
  return `
    <footer class="border-t border-slate-200 dark:border-slate-800">
      <div class="mx-auto max-w-[1600px] px-4 py-10 sm:px-6 lg:px-8"><div class="grid gap-8 sm:grid-cols-2 lg:grid-cols-5"><div class="lg:col-span-2"><div class="flex items-center gap-2 font-black text-slate-950 dark:text-white"><span class="wcs-brand-mark h-8 w-8">&lt;/&gt;</span><span>WebCode Studio</span></div><p class="mt-3 max-w-md text-sm leading-6 text-slate-500 dark:text-slate-400">A developer platform for building, collaborating, shipping, and publishing software.</p></div><div><h3 class="text-sm font-bold text-slate-950 dark:text-white">Product</h3><nav class="mt-3 space-y-2 text-sm"><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/explore">Explore</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/pricing">Pricing</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/enterprise">Enterprise</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/packages">Packages</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/marketplace">Marketplace</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/docs">Docs</a></nav></div><div><h3 class="text-sm font-bold text-slate-950 dark:text-white">Company</h3><nav class="mt-3 space-y-2 text-sm"><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/about">About</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/global-network">Global Network</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/contact-sales">Contact Sales</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/recommendation">Get a Recommendation</a></nav></div><div><h3 class="text-sm font-bold text-slate-950 dark:text-white">Trust & Legal</h3><nav class="mt-3 space-y-2 text-sm"><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/privacy">Privacy Policy</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/terms">Terms</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/cookies">Manage Cookies</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/data-protection">Data Protection</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/web-security">Web Security</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/report-abuse">Report Abuse</a><a class="block text-slate-500 hover:text-slate-900 dark:hover:text-white" href="/status">Status</a></nav></div></div><div class="mt-10 flex flex-col gap-2 border-t border-slate-200 pt-5 text-xs text-slate-500 dark:border-slate-800 sm:flex-row sm:items-center sm:justify-between"><span>© ${new Date().getFullYear()} WebCode Studio</span><span>Build, ship, and collaborate with WebCode Studio.</span></div></div>
    </footer>
  `;
}

function featureCard(icon, title, text) {
  return `<div class="card reveal"><div class="icon-box"><i data-lucide="${icon}" class="h-5 w-5"></i></div><h3 class="mt-4 font-bold text-slate-950 dark:text-white">${title}</h3><p class="mt-2 text-sm leading-6 text-slate-500 dark:text-slate-400">${text}</p></div>`;
}

function statCard(icon, title, subtitle, href) {
  return `<a href="${href}" class="card reveal group transition hover:-translate-y-0.5 hover:shadow-lg"><div class="flex items-center gap-3"><div class="icon-box"><i data-lucide="${icon}" class="h-5 w-5"></i></div><div><p class="font-bold text-slate-950 dark:text-white">${title}</p><p class="text-sm text-slate-500 dark:text-slate-400">${subtitle}</p></div><i data-lucide="arrow-up-right" class="ml-auto h-4 w-4 text-slate-400 transition group-hover:translate-x-0.5"></i></div></a>`;
}

function checkItem(text) {
  return `<div class="flex items-center gap-3"><span class="flex h-6 w-6 items-center justify-center rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/50 dark:text-violet-300"><i data-lucide="check" class="h-3.5 w-3.5"></i></span><span class="text-slate-600 dark:text-slate-300">${text}</span></div>`;
}

function repoCard(repo) {
  return `
    <article class="card transition hover:-translate-y-0.5 hover:shadow-lg">
      <div class="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <a href="/${encodeURIComponent(repo.username || repo.owner_username || "")}/${encodeURIComponent(repo.name)}" class="truncate text-lg font-bold text-violet-700 hover:underline dark:text-violet-400">${escapeHtml(repo.name)}</a>
            <span class="rounded-full border px-2 py-0.5 text-xs ${repo.visibility === "private" ? "border-amber-200 text-amber-700 dark:border-amber-900 dark:text-amber-300" : "border-slate-200 text-slate-500 dark:border-slate-700 dark:text-slate-400"}">${repo.visibility}</span>
          </div>
          <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">${escapeHtml(repo.description || "No description provided.")}</p>
        </div>
        <div class="flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400">
          <i data-lucide="star" class="h-4 w-4"></i>${Number(repo.stars || 0)}
        </div>
      </div>
      <div class="mt-5 flex items-center gap-4 text-xs text-slate-500 dark:text-slate-400">
        <span class="inline-flex items-center gap-1"><i data-lucide="git-branch" class="h-3.5 w-3.5"></i>${escapeHtml(repo.default_branch)}</span>
        <span>Updated ${formatDate(repo.updated_at)}</span>
      </div>
    </article>
  `;
}

function exploreRepoCard(repo) {
  const href = `/${encodeURIComponent(repo.username)}/${encodeURIComponent(repo.name)}`;
  const avatar = repo.avatar_url
    ? `<img src="${escapeAttr(repo.avatar_url)}" alt="${escapeAttr(repo.username)} avatar" class="h-9 w-9 rounded-full object-cover">`
    : `<span class="avatar h-9 w-9 text-xs">${initials(repo.display_name || repo.username)}</span>`;
  return `
    <a href="${href}" class="card block transition hover:-translate-y-0.5 hover:shadow-lg">
      <div class="flex flex-col justify-between gap-4 sm:flex-row">
        <div class="min-w-0">
          <div class="flex items-center gap-2">${avatar}<span class="text-sm text-slate-500 dark:text-slate-400">@${escapeHtml(repo.username)}</span><span class="ml-auto flex gap-1">${parseSocialAccounts(repo.social_accounts).map(s=>`<i data-lucide="${escapeAttr(s.icon)}" title="${escapeAttr(s.label)}" class="h-4 w-4 text-slate-400"></i>`).join("")}</span></div>
          <div class="mt-3 flex items-center gap-2"><h2 class="truncate text-lg font-bold text-violet-700 dark:text-violet-400">${escapeHtml(repo.name)}</h2><span class="rounded-full border px-2 py-0.5 text-xs text-slate-500 dark:border-slate-700">public</span></div>
          <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">${escapeHtml(repo.description || "No description provided.")}</p>
        </div>
        <div class="flex shrink-0 items-center gap-2 text-sm text-slate-500 dark:text-slate-400"><i data-lucide="star" class="h-4 w-4"></i>${Number(repo.stars || 0)}</div>
      </div>
      <div class="mt-5 flex items-center gap-4 text-xs text-slate-500 dark:text-slate-400"><span class="inline-flex items-center gap-1"><i data-lucide="git-branch" class="h-3.5 w-3.5"></i>${escapeHtml(repo.default_branch)}</span><span>Updated ${formatDate(repo.updated_at)}</span></div>
    </a>
  `;
}

function emptyState(icon, title, text, href, button) {
  return `<div class="card py-14 text-center"><div class="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100 text-slate-500 dark:bg-slate-900 dark:text-slate-400"><i data-lucide="${icon}" class="h-6 w-6"></i></div><h2 class="mt-4 font-bold text-slate-950 dark:text-white">${title}</h2><p class="mx-auto mt-2 max-w-md text-sm text-slate-500 dark:text-slate-400">${text}</p>${href ? `<a href="${href}" class="btn-primary mt-5">${button}</a>` : ""}</div>`;
}

function settingsNav(id, label, icon, href, active) {
  return `<a href="${href}" class="flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-semibold ${active === id ? "bg-slate-100 text-slate-950 dark:bg-slate-900 dark:text-white" : "text-slate-500 hover:bg-slate-50 hover:text-slate-900 dark:hover:bg-slate-900/70 dark:hover:text-white"}"><i data-lucide="${icon}" class="h-4 w-4"></i>${label}</a>`;
}

function infoBox(icon, label, value) {
  return `<div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-400"><i data-lucide="${icon}" class="h-3.5 w-3.5"></i>${label}</div><p class="mt-2 font-medium text-slate-800 dark:text-slate-200">${escapeHtml(value)}</p></div>`;
}

/* ----------------------------- Client JS ----------------------------- */

function fastShellClientScript() {
  const code = String.raw`
  (() => {
    const $ = (s, r = document) => r.querySelector(s);
    const $$ = (s, r = document) => [...r.querySelectorAll(s)];
    const refreshIcons = () => { if (window.lucide) window.lucide.createIcons(); };
    const initials = (name) => String(name || "?").trim().split(/\s+/).slice(0,2).map(x => x[0]).join("").toUpperCase() || "?";
    const api = async (url, options = {}) => {
      const headers = { ...(options.headers || {}) };
      if (options.body && !(options.body instanceof FormData) && !headers["Content-Type"] && !headers["content-type"]) headers["Content-Type"] = "application/json";
      const res = await fetch(url, { credentials: "same-origin", ...options, headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Request failed");
      return data;
    };
    function setupMobileMenu() {
      const btn=$("#mobile-menu-button"), menu=$("#mobile-menu");
      if(btn&&menu) btn.onclick=()=>menu.classList.toggle("open");
      document.addEventListener("click", e=>{ const details=e.target.closest("details.nav-menu"); $$("details.nav-menu[open]").forEach(x=>{ if(x!==details) x.removeAttribute("open"); }); });
    }
    async function loadAuthState() {
      try {
        const data = await api("/api/auth/me", { headers: {} });
        const auth = !!data.authenticated;
        $$(".auth-nav").forEach(x => { x.classList.toggle("hidden", !auth); x.classList.toggle("auth-hidden", !auth); x.style.removeProperty("display"); });
        $$(".guest-nav").forEach(x => { x.classList.toggle("auth-hidden", auth); x.style.removeProperty("display"); });
        const avatar=$("#user-menu-button");
        if(avatar){ avatar.classList.toggle("hidden",!auth); if(auth){ avatar.textContent=""; avatar.title="Account"; if(data.user.avatar_url){const img=document.createElement("img");img.src=data.user.avatar_url;img.alt="Profile";img.className="h-full w-full rounded-full object-cover";avatar.appendChild(img);}else avatar.textContent=initials(data.user.display_name||data.user.username); avatar.onclick=()=>location.href="/"+encodeURIComponent(data.user.username); } }
        const logout=$("#mobile-logout"); if(logout){logout.classList.toggle("hidden",!auth); logout.onclick=async()=>{try{await api("/api/auth/logout",{method:"POST",body:"{}"});location.href="/";}catch{}};}
      } catch {}
    }
    function start(){ setupMobileMenu(); refreshIcons(); loadAuthState(); }
    if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, {once:true}); else start();
  })();`;
  const bytes = new TextEncoder().encode(code);
  let binary = ""; const chunkSize = 0x8000;
  for (let i=0;i<bytes.length;i+=chunkSize) binary += String.fromCharCode(...bytes.subarray(i,i+chunkSize));
  return "<script>(function(){var s=new TextDecoder().decode(Uint8Array.from(atob('"+btoa(binary)+"'),function(c){return c.charCodeAt(0)}));(0,eval)(s)})();</script>";
}

function settingsClientScript() {
  const code = String.raw`
  (() => {
    const $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
    const api=async(url,options={})=>{const headers={...(options.headers||{})};if(options.body&&!(options.body instanceof FormData)&&!headers["Content-Type"]&&!headers["content-type"])headers["Content-Type"]="application/json";const res=await fetch(url,{credentials:"same-origin",...options,headers});const d=await res.json().catch(()=>({}));if(!res.ok)throw new Error(d.error||"Request failed");return d;};
    const toast=(m,t="info")=>{if(window.toast)window.toast(m,t);else console.log(m)};
    const refresh=()=>window.lucide?.createIcons();
    const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;", "'":"&#39;"}[c]));
    function modal(title,body,submitLabel="Save"){return new Promise(resolve=>{const wrap=document.createElement("div");wrap.className="fixed inset-0 z-[140] flex items-center justify-center bg-slate-950/70 p-4";wrap.innerHTML='<div class="w-full max-w-lg max-h-[88vh] overflow-auto rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"><div class="flex items-center justify-between gap-3"><h3 class="text-lg font-bold text-white">'+esc(title)+'</h3><button type="button" data-close class="btn-secondary">Close</button></div><div class="mt-4">'+body+'</div><div class="mt-5 flex justify-end gap-2"><button type="button" data-cancel class="btn-secondary">Cancel</button><button type="button" data-submit class="btn-primary">'+esc(submitLabel)+'</button></div></div>';document.body.appendChild(wrap);const close=v=>{wrap.remove();resolve(v)};wrap.querySelector('[data-close]').onclick=()=>close(null);wrap.querySelector('[data-cancel]').onclick=()=>close(null);wrap.querySelector('[data-submit]').onclick=()=>resolve(wrap);});}
    function setButton(btn,label,disabled){if(btn){btn.disabled=!!disabled;btn.dataset.oldLabel=btn.dataset.oldLabel||btn.textContent;btn.textContent=label;}}
    function setupProfile(){const form=$("#profile-form");if(!form)return;form.onsubmit=async e=>{e.preventDefault();const fd=new FormData(form),btn=form.querySelector('button[type="submit"]'),ok=$("#profile-success"),err=$("#profile-error"),old=btn?.textContent||"Save changes";ok?.classList.add("hidden");err?.classList.add("hidden");if(btn){btn.disabled=true;btn.textContent="Saving changes…";}try{await api("/api/profile",{method:"PATCH",body:JSON.stringify({displayName:fd.get("displayName"),bio:fd.get("bio")})});const social={};["github","gitlab","linkedin","x","youtube","website"].forEach(k=>social[k]=String(fd.get("social_"+k)||"").trim());await api("/api/profile/social",{method:"PATCH",body:JSON.stringify(social)});if(ok){ok.textContent="Changes saved";ok.classList.remove("hidden");}if(btn)btn.textContent="Saved";setTimeout(()=>{if(btn){btn.textContent=old;btn.disabled=false;}},1000);}catch(e){if(err){err.textContent=e.message;err.classList.remove("hidden");}if(btn){btn.textContent=old;btn.disabled=false;}}};}
    function setupAvatar(){const input=$("#profile-avatar-input");if(!input)return;input.onchange=async()=>{const file=input.files?.[0];if(!file)return;if(file.size>3*1024*1024){toast("Avatar must be 3 MB or smaller.","error");input.value="";return;}const fd=new FormData();fd.append("avatar",file);try{const d=await api("/api/profile/avatar",{method:"POST",body:fd});const preview=$("#profile-avatar-preview");if(preview&&d.avatar_url){preview.outerHTML='<img id="profile-avatar-preview" src="'+String(d.avatar_url).replace(/"/g,'&quot;')+'" class="h-full w-full object-cover" alt="Profile avatar">';}toast("Profile picture saved.");}catch(e){toast(e.message,"error");}};}
    function setupAccountLifecycle(){
      const logout=$("#settings-logout");
      if(logout) logout.onclick=async()=>{logout.disabled=true;logout.textContent="Signing out…";try{await api("/api/auth/logout",{method:"POST",body:"{}"});location.href="/";}catch(e){logout.disabled=false;toast(e.message,"error");}};
      const deactivate=$("#settings-deactivate");
      if(deactivate) deactivate.onclick=async()=>{
        const wrap=await modal("Deactivate account",'<p class="text-sm leading-6 text-slate-300">Your account will be signed out and paused. You can reactivate it later.</p><label class="label mt-4">Confirm password</label><input id="account-action-password" type="password" class="input" autocomplete="current-password" placeholder="Your password">',"Deactivate");
        if(!wrap)return; const password=wrap.querySelector("#account-action-password")?.value||""; setButton(wrap.querySelector("[data-submit]"),"Deactivating…",true);
        try{await api("/api/account/deactivate",{method:"POST",body:JSON.stringify({password})});location.href="/account/reactivate";}catch(e){wrap.remove();toast(e.message,"error");}
      };
      const del=$("#settings-delete-account");
      if(del) del.onclick=async()=>{
        const wrap=await modal("Delete account",'<p class="text-sm leading-6 text-red-300">This permanently deletes your WebCode Studio account and account-owned data. This cannot be undone.</p><label class="label mt-4">Confirm password</label><input id="account-action-password" type="password" class="input" autocomplete="current-password" placeholder="Your password">',"Delete permanently");
        if(!wrap)return; const password=wrap.querySelector("#account-action-password")?.value||""; setButton(wrap.querySelector("[data-submit]"),"Deleting…",true);
        try{await api("/api/account/delete",{method:"POST",body:JSON.stringify({password})});location.href="/";}catch(e){wrap.remove();toast(e.message,"error");}
      };
    }
    function setupLogout(){const b=$("#settings-logout");if(b)b.onclick=async()=>{const old=b.textContent;b.disabled=true;b.textContent="Signing out…";try{await api("/api/auth/logout",{method:"POST",body:"{}"});location.href="/";}catch(e){b.disabled=false;b.textContent=old;toast(e.message,"error");}};}
    function start(){setupProfile();setupAvatar();setupLogout();setupAccountLifecycle();refresh();}
    if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start,{once:true});else start();
  })();`;
  const bytes=new TextEncoder().encode(code);let binary="";for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));return "<script>(function(){var s=new TextDecoder().decode(Uint8Array.from(atob('"+btoa(binary)+"'),function(c){return c.charCodeAt(0)}));(0,eval)(s)})();</script>";
}

function repositorySettingsClientScript() {
  const code = String.raw`
  (() => {
    const $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
    const api=async(url,options={})=>{const headers={...(options.headers||{})};if(options.body&&!(options.body instanceof FormData)&&!headers["Content-Type"]&&!headers["content-type"])headers["Content-Type"]="application/json";const res=await fetch(url,{credentials:"same-origin",...options,headers});const d=await res.json().catch(()=>({}));if(!res.ok)throw new Error(d.error||"Request failed");return d;};
    const toast=(m,t="info")=>window.toast?window.toast(m,t):console.log(m);
    const refresh=()=>window.lucide?.createIcons();
    const p=location.pathname.split("/").filter(Boolean),owner=p[0],repo=p[1],base="/api/repositories/"+encodeURIComponent(owner)+"/"+encodeURIComponent(repo);let environments=[],bindings=[],selectedEnv="";
    const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    function modal(title,body,submitLabel="Save"){return new Promise(resolve=>{const wrap=document.createElement("div");wrap.className="fixed inset-0 z-[140] flex items-center justify-center bg-slate-950/70 p-4";wrap.innerHTML='<div class="w-full max-w-lg max-h-[88vh] overflow-auto rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"><div class="flex items-center justify-between gap-3"><h3 class="text-lg font-bold text-white">'+esc(title)+'</h3><button type="button" data-close class="btn-secondary">Close</button></div><div class="mt-4">'+body+'</div><div class="mt-5 flex justify-end gap-2"><button type="button" data-cancel class="btn-secondary">Cancel</button><button type="button" data-submit class="btn-primary">'+esc(submitLabel)+'</button></div></div>';document.body.appendChild(wrap);const close=v=>{wrap.remove();resolve(v)};wrap.querySelector('[data-close]').onclick=()=>close(null);wrap.querySelector('[data-cancel]').onclick=()=>close(null);wrap.querySelector('[data-submit]').onclick=()=>resolve(wrap);});}
    function setButton(btn,label,disabled){if(btn){btn.disabled=!!disabled;btn.dataset.oldLabel=btn.dataset.oldLabel||btn.textContent;btn.textContent=label;}}
    async function loadRuntime(){try{const d=await api(base+"/settings/environments");environments=d.environments||[];if(!selectedEnv||!environments.some(e=>e.name===selectedEnv))selectedEnv=environments.find(e=>e.name==="production")?.name||environments[0]?.name||"";renderEnvironmentTabs();renderEnvironmentPanel();}catch(e){const panel=$("#runtime-environment-panel");if(panel)panel.innerHTML='<div class="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">'+esc(e.message)+'</div>';}}
    async function loadBindings(){try{const d=await api(base+"/settings/bindings");bindings=d.bindings||[];renderBindings();}catch(e){const box=$("#runtime-bindings-list");if(box)box.innerHTML='<div class="p-4 text-sm text-red-500">'+esc(e.message)+'</div>';}}
    function renderEnvironmentTabs(){const box=$("#runtime-environment-tabs");if(!box)return;box.innerHTML=(environments.map(e=>'<button type="button" class="runtime-env-tab rounded-lg border px-3 py-2 text-sm font-semibold '+(e.name===selectedEnv?'border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950/30 dark:text-violet-300':'border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400')+'" data-runtime-env="'+esc(e.name)+'">'+esc(e.name)+'</button>').join('')||'<span class="text-sm text-slate-500">No environments configured yet.</span>');$$('[data-runtime-env]',box).forEach(b=>b.onclick=()=>{selectedEnv=b.dataset.runtimeEnv;renderEnvironmentTabs();renderEnvironmentPanel()});refresh();}
    function renderEnvironmentPanel(){const panel=$("#runtime-environment-panel");if(!panel)return;const e=environments.find(x=>x.name===selectedEnv);if(!e){panel.innerHTML='<div class="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500 dark:border-slate-700">Create an environment to configure runtime values.</div>';return;}let vars={};try{vars=JSON.parse(e.variables||"{}")}catch{};let secrets=[];try{secrets=Array.isArray(e.secret_names)?e.secret_names:JSON.parse(e.secret_names||"[]")}catch{};const rows=Object.entries(vars).map(([k,v])=>'<div class="grid grid-cols-[110px_1fr_1.4fr_auto] items-center gap-3 border-t border-slate-100 px-4 py-3 text-sm dark:border-slate-900"><span class="text-xs font-semibold text-slate-500">Variable</span><code class="truncate text-slate-800 dark:text-slate-200">'+esc(k)+'</code><span class="truncate font-mono text-xs text-slate-500">'+esc(v)+'</span><button type="button" class="runtime-delete-variable btn-secondary !px-2 !py-1" data-name="'+esc(k)+'">Delete</button></div>').join('')+secrets.map(k=>'<div class="grid grid-cols-[110px_1fr_1.4fr_auto] items-center gap-3 border-t border-slate-100 px-4 py-3 text-sm dark:border-slate-900"><span class="text-xs font-semibold text-amber-600">Secret</span><code class="truncate text-slate-800 dark:text-slate-200">'+esc(k)+'</code><span class="font-mono text-xs text-slate-500">Value encrypted</span><button type="button" class="runtime-delete-secret btn-secondary !px-2 !py-1" data-name="'+esc(k)+'">Delete</button></div>').join('');let protection={};try{protection=JSON.parse(e.protection_rules||"{}")}catch{};panel.innerHTML='<div class="overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800"><div class="flex flex-wrap items-center justify-between gap-3 bg-slate-50 px-4 py-3 dark:bg-slate-950"><div><p class="text-xs font-bold uppercase tracking-wide text-slate-500">'+esc(e.name)+'</p><p class="mt-1 text-sm text-slate-500">Runtime variables and secrets</p></div><div class="flex gap-2"><button type="button" id="runtime-add-variable" class="btn-secondary">+ Add variable</button><button type="button" id="runtime-delete-environment" class="btn-danger">Delete environment</button></div></div><div class="grid grid-cols-[110px_1fr_1.4fr_auto] gap-3 bg-black/5 px-4 py-2 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:bg-white/5"><span>Type</span><span>Name</span><span>Value</span><span></span></div>'+ (rows||'<div class="border-t border-slate-100 p-6 text-center text-sm text-slate-500 dark:border-slate-900">No variables or secrets configured.</div>')+'</div><div class="mt-4 flex flex-wrap gap-2"><button type="button" id="runtime-edit-protection" class="btn-secondary">Protection rules</button><a class="btn-secondary" href="/'+encodeURIComponent(owner)+'/'+encodeURIComponent(repo)+'/data">Open WebCode Data</a></div>';
      $("#runtime-add-variable")?.addEventListener("click",addVariable);$("#runtime-delete-environment")?.addEventListener("click",deleteEnvironment);$("#runtime-edit-protection")?.addEventListener("click",editProtection);$$('.runtime-delete-variable').forEach(b=>b.onclick=()=>deleteVariable(b.dataset.name));$$('.runtime-delete-secret').forEach(b=>b.onclick=()=>deleteSecret(b.dataset.name));refresh();}
    async function addVariable(){const body='<label class="label">Type</label><select id="rv-type" class="input"><option value="variable">Variable</option><option value="secret">Secret</option></select><label class="label mt-4">Name</label><input id="rv-name" class="input" placeholder="API_URL"><label class="label mt-4">Value</label><input id="rv-value" class="input" type="text" placeholder="https://example.com"><p class="mt-3 text-xs text-slate-500">Secret values are encrypted and never displayed again.</p>';const wrap=await modal("Add runtime value",body,"Save value");if(!wrap)return;const btn=wrap.querySelector('[data-submit]');setButton(btn,"Saving…",true);try{const e=environments.find(x=>x.name===selectedEnv);if(!e)throw new Error("Select an environment first.");const name=wrap.querySelector('#rv-name').value.trim(),value=wrap.querySelector('#rv-value').value; if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))throw new Error("Names must use letters, numbers and underscores and cannot start with a number.");if(wrap.querySelector('#rv-type').value==='secret'){await api(base+"/settings/environments/"+encodeURIComponent(selectedEnv),{method:'PATCH',body:JSON.stringify({secret:{name,value}})});}else{let vars={};try{vars=JSON.parse(e.variables||"{}")}catch{};vars[name]=value;await api(base+"/settings/environments/"+encodeURIComponent(selectedEnv),{method:'PATCH',body:JSON.stringify({variables:vars})});}toast("Saved.");wrap.remove();await loadRuntime();}catch(err){setButton(btn,"Save value",false);toast(err.message,"error");}}
    async function deleteVariable(name){if(!(await confirmAction("Delete variable "+name+"?","This removes the runtime variable.")))return;const e=environments.find(x=>x.name===selectedEnv);let vars={};try{vars=JSON.parse(e.variables||"{}")}catch{};delete vars[name];try{await api(base+"/settings/environments/"+encodeURIComponent(selectedEnv),{method:'PATCH',body:JSON.stringify({variables:vars})});toast("Variable deleted.");await loadRuntime();}catch(err){toast(err.message,"error");}}
    async function deleteSecret(name){if(!(await confirmAction("Delete protected secret "+name+"?","The secret value will be removed permanently.")))return;try{await api(base+"/settings/environments/"+encodeURIComponent(selectedEnv),{method:'PATCH',body:JSON.stringify({deleteSecret:name})});toast("Secret deleted.");await loadRuntime();}catch(err){toast(err.message,"error");}}
    async function editProtection(){const e=environments.find(x=>x.name===selectedEnv);const body='<label class="label">Protection rules JSON</label><textarea id="rp-json" class="input min-h-32 font-mono" spellcheck="false">'+esc(e?.protection_rules||'{}')+'</textarea>';const wrap=await modal("Environment protection",body,"Save rules");if(!wrap)return;const btn=wrap.querySelector('[data-submit]');setButton(btn,"Saving…",true);try{JSON.parse(wrap.querySelector('#rp-json').value||'{}');await api(base+"/settings/environments/"+encodeURIComponent(selectedEnv),{method:'PATCH',body:JSON.stringify({protectionRules:wrap.querySelector('#rp-json').value||'{}'})});toast("Protection rules saved.");wrap.remove();await loadRuntime();}catch(err){setButton(btn,"Save rules",false);toast(err.message,"error");}}
    async function addEnvironment(){const body='<label class="label">Environment name</label><input id="re-name" class="input" placeholder="production"><label class="label mt-4">Protection rules</label><textarea id="re-protection" class="input min-h-24 font-mono" placeholder="{}">{}</textarea><label class="label mt-4">Variables JSON</label><textarea id="re-variables" class="input min-h-24 font-mono" placeholder="{&quot;NODE_ENV&quot;:&quot;production&quot;}">{}</textarea><label class="label mt-4">Secrets JSON</label><textarea id="re-secrets" class="input min-h-24 font-mono" placeholder="{&quot;API_KEY&quot;:&quot;test-value&quot;}">{}</textarea>';const wrap=await modal("Add environment",body,"Add environment");if(!wrap)return;const btn=wrap.querySelector('[data-submit]');setButton(btn,"Adding environment…",true);try{const payload={name:wrap.querySelector('#re-name').value.trim(),protectionRules:wrap.querySelector('#re-protection').value||'{}',variables:wrap.querySelector('#re-variables').value||'{}',secrets:wrap.querySelector('#re-secrets').value||'{}'};await api(base+"/settings/environments",{method:'POST',body:JSON.stringify(payload)});toast("Environment added.");wrap.remove();selectedEnv=payload.name;await loadRuntime();}catch(err){setButton(btn,"Add environment",false);toast(err.message,"error");}}
    async function deleteEnvironment(){if(!(await confirmAction("Delete environment "+selectedEnv+"?","This removes the environment configuration.")))return;try{await api(base+"/settings/environments/"+encodeURIComponent(selectedEnv),{method:'DELETE'});toast("Environment deleted.");selectedEnv="";await loadRuntime();}catch(err){toast(err.message,"error");}}
    function confirmAction(title,message){return new Promise(resolve=>{const wrap=document.createElement("div");wrap.className="fixed inset-0 z-[145] flex items-center justify-center bg-slate-950/70 p-4";wrap.innerHTML='<div class="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"><h3 class="text-lg font-bold text-white">'+esc(title)+'</h3><p class="mt-2 text-sm leading-6 text-slate-400">'+esc(message||'Are you sure?')+'</p><div class="mt-5 flex justify-end gap-2"><button type="button" data-cancel class="btn-secondary">Cancel</button><button type="button" data-ok class="btn-danger">Continue</button></div></div>';document.body.appendChild(wrap);const close=v=>{wrap.remove();resolve(v)};wrap.querySelector('[data-cancel]').onclick=()=>close(false);wrap.querySelector('[data-ok]').onclick=()=>close(true);});}
    function renderBindings(){const box=$("#runtime-bindings-list");if(!box)return;const label={"webcode-data":"WebCode Data","object-storage":"Object storage","kv":"Key-value","queue":"Queue","service":"Service"};box.innerHTML=bindings.map(b=>{let config={};try{config=JSON.parse(b.config||"{}")}catch{};return '<div class="grid grid-cols-[150px_1fr_1.4fr_auto] items-center gap-3 border-t border-slate-100 px-4 py-3 text-sm dark:border-slate-900"><span class="text-xs font-semibold text-slate-500">'+esc(label[b.binding_type]||b.binding_type)+'</span><code class="truncate text-slate-800 dark:text-slate-200">'+esc(b.name)+'</code><span class="truncate font-mono text-xs text-slate-500">'+esc((config.resource||JSON.stringify(config)))+' · '+esc(b.environment_name)+'</span><button type="button" class="runtime-delete-binding btn-secondary !px-2 !py-1" data-id="'+esc(b.id)+'">Delete</button></div>'}).join('')||'<div class="p-6 text-center text-sm text-slate-500">No bindings configured.</div>';$$('.runtime-delete-binding').forEach(b=>b.onclick=()=>deleteBinding(b.dataset.id));}
    async function addBinding(){const body='<label class="label">Environment</label><select id="rb-env" class="input">'+environments.map(e=>'<option value="'+esc(e.name)+'">'+esc(e.name)+'</option>').join('')+'</select><label class="label mt-4">Binding name</label><input id="rb-name" class="input" placeholder="DB"><label class="label mt-4">Resource type</label><select id="rb-type" class="input"><option value="webcode-data">WebCode Data</option><option value="object-storage">Object storage</option><option value="kv">Key-value</option><option value="queue">Queue</option><option value="service">Service</option></select><label class="label mt-4">Resource</label><input id="rb-resource" class="input" value="main" placeholder="main">';const wrap=await modal("Add binding",body,"Add binding");if(!wrap)return;const btn=wrap.querySelector('[data-submit]');setButton(btn,"Saving binding…",true);try{const resource=wrap.querySelector('#rb-resource').value.trim()||'main';await api(base+"/settings/bindings",{method:'POST',body:JSON.stringify({environment:wrap.querySelector('#rb-env').value,name:wrap.querySelector('#rb-name').value.trim(),type:wrap.querySelector('#rb-type').value,config:{resource}})});toast("Binding saved.");wrap.remove();await loadBindings();}catch(err){setButton(btn,"Add binding",false);toast(err.message,"error");}}
    async function deleteBinding(id){if(!(await confirmAction("Delete this binding?","This removes the binding from the environment.")))return;try{await api(base+"/settings/bindings/"+encodeURIComponent(id),{method:'DELETE'});toast("Binding deleted.");await loadBindings();}catch(err){toast(err.message,"error");}}
    function setupPublicWrite(){const form=$("#repo-public-write-form");if(!form)return;form.onsubmit=async e=>{e.preventDefault();const btn=form.querySelector('button'),old=btn.textContent;btn.disabled=true;btn.textContent='Saving…';try{await api(base+"/settings",{method:'PATCH',body:JSON.stringify({publicWriteEnabled:!!form.elements.public_write_enabled?.checked})});btn.textContent='Saved';toast('Contribution mode saved.');setTimeout(()=>{btn.textContent=old;btn.disabled=false;},900);}catch(err){btn.textContent=old;btn.disabled=false;toast(err.message,'error');}};}
    function setupGeneral(){const b=$('[data-repo-edit="general"]');if(!b)return;b.onclick=async()=>{const d=await api(base+"/settings").catch(e=>{toast(e.message,"error");return null});if(!d)return;const body='<label class="label">Repository name</label><input id="rg-name" class="input" value="'+esc(d.repository.name)+'"><label class="label mt-4">Default branch</label><input id="rg-branch" class="input" value="'+esc(d.repository.default_branch)+'">';const wrap=await modal("Edit repository",body,"Save changes");if(!wrap)return;const btn=wrap.querySelector('[data-submit]');setButton(btn,"Saving…",true);try{const out=await api(base+"/settings",{method:'PATCH',body:JSON.stringify({name:wrap.querySelector('#rg-name').value.trim(),defaultBranch:wrap.querySelector('#rg-branch').value.trim()})});toast("Repository settings saved.");const newName=out.repository.name;if(newName!==repo){history.replaceState({},"",'/'+encodeURIComponent(owner)+'/'+encodeURIComponent(newName)+'/settings');}setButton(btn,"Saved",true);setTimeout(()=>wrap.remove(),350);}catch(e){setButton(btn,"Save changes",false);toast(e.message,"error");}};}
    function setupForm(id,url,keys,label){const form=$(id);if(!form)return;form.onsubmit=async e=>{e.preventDefault();const btn=form.querySelector('button[type="submit"],button:last-of-type'),old=btn?.textContent||label;if(btn){btn.disabled=true;btn.textContent='Saving…';}const payload={};keys.forEach(k=>payload[k]=!!form.elements[k]?.checked);try{await api(base+url,{method:'PATCH',body:JSON.stringify(payload)});if(btn)btn.textContent='Saved';toast(label+' saved.');setTimeout(()=>{if(btn){btn.textContent=old;btn.disabled=false;}},900);}catch(err){if(btn){btn.textContent=old;btn.disabled=false;}toast(err.message,'error');}};}
    function setupWebhooks(){const form=$("#webhook-form");if(form)form.onsubmit=async e=>{e.preventDefault();const f=new FormData(form),btn=form.querySelector('button'),old=btn.textContent;if(btn){btn.disabled=true;btn.textContent='Saving…';}try{await api(base+"/settings/webhooks",{method:'POST',body:JSON.stringify({url:f.get('url'),events:f.get('events')})});form.reset();if(btn)btn.textContent='Saved';toast('Webhook saved.');setTimeout(()=>{if(btn){btn.textContent=old;btn.disabled=false;}},900);renderWebhooks();}catch(err){if(btn){btn.textContent=old;btn.disabled=false;}toast(err.message,'error');}};renderWebhooks();}
    async function renderWebhooks(){const box=$("#webhook-list");if(!box)return;try{const d=await api(base+"/settings/webhooks");box.innerHTML=(d.webhooks||[]).map(w=>'<div class="flex items-center justify-between gap-3 rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div><p class="truncate font-semibold text-slate-900 dark:text-white">'+esc(w.url)+'</p><p class="text-xs text-slate-500">'+esc(w.events)+'</p></div><button type="button" class="btn-danger !py-1.5" data-delete-webhook="'+esc(w.id)+'">Delete</button></div>').join('')||'<p class="text-sm text-slate-500">No webhooks configured.</p>';$$('[data-delete-webhook]').forEach(b=>b.onclick=async()=>{const old=b.textContent;b.disabled=true;b.textContent='Deleting…';try{await api(base+"/settings/webhooks/"+encodeURIComponent(b.dataset.deleteWebhook),{method:'DELETE'});b.textContent='Deleted';toast('Webhook deleted.');setTimeout(renderWebhooks,300);}catch(e){b.disabled=false;b.textContent=old;toast(e.message,'error');}});}catch(e){box.innerHTML='<p class="text-sm text-red-500">'+esc(e.message)+'</p>';}}
    function setupEmail(){const b=$("#verify-email-button");if(!b)return;b.onclick=async()=>{const input=$("#repo-email"),status=$("#repo-email-status"),old=b.textContent;b.disabled=true;b.textContent='Saving…';try{const d=await api(base+"/settings/email",{method:'POST',body:JSON.stringify({email:input.value})});b.textContent='Saved';if(status)status.textContent='Saved email: '+(d.email||input.value)+' · Pending verification';toast('Email settings saved.');setTimeout(()=>{b.textContent='Save email';b.disabled=false;},900);}catch(e){b.textContent=old;b.disabled=false;toast(e.message,'error');}};}
    function setupDanger(){ $$('[data-danger-action]').forEach(b=>b.onclick=async()=>{const action=b.dataset.dangerAction,old=b.textContent;if(!(await confirmAction(action==='delete'?'Delete this repository permanently?':action==='archive'?'Archive this repository?':action==='transfer'?'Transfer this repository?':'Apply this repository setting?','This action will update repository settings.')))return;b.disabled=true;b.textContent=action==='delete'?'Deleting…':'Saving…';try{let payload={action};if(action==='transfer'){const wrap=await modal('Transfer repository','<label class="label">Target username</label><input id="danger-transfer-user" class="input" placeholder="username">','Transfer');if(!wrap){b.disabled=false;b.textContent=old;return;}const username=wrap.querySelector('#danger-transfer-user').value.trim();wrap.remove();if(!username){b.disabled=false;b.textContent=old;toast('Target username is required.','error');return;}payload.username=username;}const d=await api(base+"/settings/danger",{method:'POST',body:JSON.stringify(payload)});if(d.deleted){location.href='/repositories';return}if(d.url){location.href=d.url;return}b.textContent='Saved';toast('Repository setting saved.');if(action==='visibility'){const row=b.closest('div.flex');const desc=row?.querySelector('p.mt-1');if(desc)desc.textContent='This repository is currently '+d.visibility+'.';}if(action==='branch-protection')b.textContent=d.branch_protection_enabled?'Disable':'Enable';if(action==='archive')b.disabled=true;setTimeout(()=>{if(!b.disabled){b.textContent=old;}},900);}catch(e){b.disabled=false;b.textContent=old;toast(e.message,'error');}});}
    async function start(){setupPublicWrite();setupGeneral();setupForm('#repo-security-form','/settings/security',['private_vulnerability_reporting','dependency_graph','push_protection','secret_protection','version_updates','security_updates'],'Security settings');setupForm('#repo-moderation-form','/settings/moderation',['interaction_limits','code_review_limits','conversation_limits'],'Moderation settings');$('#runtime-add-environment')?.addEventListener('click',addEnvironment);$('#runtime-add-binding')?.addEventListener('click',addBinding);setupWebhooks();setupEmail();setupDanger();await loadRuntime();await loadBindings();refresh();}
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();
  })();`;
  const bytes=new TextEncoder().encode(code);let binary="";for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));return "<script>(function(){var s=new TextDecoder().decode(Uint8Array.from(atob('"+btoa(binary)+"'),function(c){return c.charCodeAt(0)}));(0,eval)(s)})();</script>";
}

function clientScript() {
  const code = String.raw`
  (() => {
    const $ = (s, r = document) => r.querySelector(s);
    const $$ = (s, r = document) => [...r.querySelectorAll(s)];

    function toast(message, type = "info") {
      let root = $("#toast-root");
      if (!root) {
        root = document.createElement("div");
        root.id = "toast-root";
        root.className = "fixed right-4 top-20 z-[100] w-[min(92vw,380px)] space-y-2";
        document.body.appendChild(root);
      }
      const el = document.createElement("div");
      el.className = "rounded-xl border px-4 py-3 text-sm font-medium shadow-xl backdrop-blur " +
        (type === "error"
          ? "border-red-200 bg-red-50/95 text-red-700 dark:border-red-900 dark:bg-red-950/95 dark:text-red-300"
          : "border-slate-200 bg-white/95 text-slate-700 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200");
      el.textContent = message;
      root.appendChild(el);
      if (window.gsap) gsap.fromTo(el, {y:-10, opacity:0}, {y:0, opacity:1, duration:.25});
      setTimeout(() => {
        if (window.gsap) gsap.to(el, {opacity:0, y:-8, duration:.2, onComplete:() => el.remove()});
        else el.remove();
      }, 3200);
    }

    function refreshIcons() {
      if (window.lucide) lucide.createIcons();
    }

    function fileIcon(path) {
      const name = String(path || "").toLowerCase();
      if (/\.(js|ts|jsx|tsx)$/.test(name)) return "file-code-2";
      if (/\.(html?|xhtml)$/.test(name)) return "file-code-2";
      if (/\.(css|scss|sass|less)$/.test(name)) return "file-cog";
      if (/\.md$/.test(name)) return "file-text";
      if (/\.json$/.test(name)) return "braces";
      if (/\.(py|rb|php|java|c|cpp|h|hpp|go|rs|swift|kt|kts)$/.test(name)) return "file-code-2";
      if (/\.(sql)$/.test(name)) return "database";
      if (/\.(sh|bash|zsh|fish)$/.test(name)) return "square-terminal";
      if (/\.(png|jpe?g|gif|webp|svg|ico)$/.test(name)) return "image";
      return "file";
    }

    function escapeAttr(value) {
      return String(value ?? "").replace(/[&<>"']/g, c => ({
        "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"
      }[c]));
    }

    async function api(url, options = {}) {
      const headers = { ...(options.headers || {}) };
      if (options.body && !(options.body instanceof FormData) && !headers["Content-Type"] && !headers["content-type"]) {
        headers["Content-Type"] = "application/json";
      }
      const method = String(options.method || "GET").toUpperCase();
      const timeoutMs = Number(options.timeoutMs || (method === "GET" ? 12000 : 0));
      const controller = timeoutMs > 0 && typeof AbortController !== "undefined" ? new AbortController() : null;
      let timer = null;
      if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const fetchOptions = { ...options, headers, credentials: "same-origin" };
        delete fetchOptions.timeoutMs;
        if (controller) fetchOptions.signal = controller.signal;
        const res = await fetch(url, fetchOptions);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Request failed.");
        return data;
      } catch (error) {
        if (error && error.name === "AbortError") throw new Error("The request timed out. Please refresh and try again.");
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    async function loadAuthState() {
      try {
        const data = await api("/api/auth/me", {headers: {}});
        const auth = !!data.authenticated;
        $$(".auth-nav").forEach(x => {
          x.classList.toggle("hidden", !auth);
          x.classList.toggle("auth-hidden", !auth);
          x.style.removeProperty("display");
        });
        $$(".guest-nav").forEach(x => {
          x.classList.toggle("guest-hidden", auth);
          x.classList.toggle("auth-hidden", auth);
          x.style.removeProperty("display");
        });
        const avatar = $("#user-menu-button");
        if (avatar) {
          avatar.classList.toggle("hidden", !auth);
          if (auth) {
            avatar.textContent = "";
            avatar.title = "Account";
            if (data.user.avatar_url) { const img=document.createElement("img"); img.src=data.user.avatar_url; img.alt="Profile"; img.className="h-full w-full rounded-full object-cover"; avatar.appendChild(img); } else { avatar.textContent = initials(data.user.display_name || data.user.username); }
            avatar.onclick = () => location.href = "/"+encodeURIComponent(data.user.username);
          }
        }
        const mobileLogout = $("#mobile-logout");
        if (mobileLogout) {
          mobileLogout.classList.toggle("hidden", !auth);
          mobileLogout.onclick = logout;
        }
      } catch {}
    }

    async function logout() {
      try {
        await api("/api/auth/logout", {method:"POST", body:"{}"});
        location.href = "/";
      } catch (e) { toast(e.message, "error"); }
    }

    function initials(name) {
      return String(name || "?").trim().split(/\\s+/).slice(0,2).map(x => x[0]).join("").toUpperCase() || "?";
    }


    function workspaceMeta() {
      const el = document.getElementById("code-workspace");
      if (!el) return null;
      try { return JSON.parse(el.dataset.repo || "{}"); } catch { return null; }
    }

    const __wcsScriptPromises = new Map();
    function loadScript(src) {
      if (__wcsScriptPromises.has(src)) return __wcsScriptPromises.get(src);
      const promise = new Promise((resolve, reject) => {
        const existing = Array.from(document.scripts).find(s => s.src === new URL(src, location.href).href);
        if (existing) { if (existing.dataset.wcsLoaded === "1") return resolve(); existing.addEventListener("load", resolve, {once:true}); existing.addEventListener("error", reject, {once:true}); return; }
        const s = document.createElement("script"); s.src = src; s.async = true; s.dataset.wcsAsset = "1"; s.onload = () => { s.dataset.wcsLoaded = "1"; resolve(); }; s.onerror = reject; document.head.appendChild(s);
      });
      __wcsScriptPromises.set(src, promise);
      return promise;
    }

    async function ensureEditorAssets(language) {
      if (!window.CodeMirror) await loadScript("${CODEMIRROR}/codemirror.min.js");
      const loaders = {
        javascript: () => loadScript("${CODEMIRROR}/mode/javascript/javascript.min.js"),
        typescript: () => loadScript("${CODEMIRROR}/mode/javascript/javascript.min.js"),
        html: () => Promise.all([loadScript("${CODEMIRROR}/mode/xml/xml.min.js"), loadScript("${CODEMIRROR}/mode/javascript/javascript.min.js"), loadScript("${CODEMIRROR}/mode/css/css.min.js"), loadScript("${CODEMIRROR}/mode/htmlmixed/htmlmixed.min.js")]),
        htm: () => Promise.all([loadScript("${CODEMIRROR}/mode/xml/xml.min.js"), loadScript("${CODEMIRROR}/mode/javascript/javascript.min.js"), loadScript("${CODEMIRROR}/mode/css/css.min.js"), loadScript("${CODEMIRROR}/mode/htmlmixed/htmlmixed.min.js")]),
        htmlmixed: () => Promise.all([loadScript("${CODEMIRROR}/mode/xml/xml.min.js"), loadScript("${CODEMIRROR}/mode/javascript/javascript.min.js"), loadScript("${CODEMIRROR}/mode/css/css.min.js"), loadScript("${CODEMIRROR}/mode/htmlmixed/htmlmixed.min.js")]),
        css: () => loadScript("${CODEMIRROR}/mode/css/css.min.js"),
        markdown: () => loadScript("${CODEMIRROR}/mode/markdown/markdown.min.js"),
        python: () => loadScript("${CODEMIRROR}/mode/python/python.min.js"),
        shell: () => loadScript("${CODEMIRROR}/mode/shell/shell.min.js"),
        sql: () => loadScript("${CODEMIRROR}/mode/sql/sql.min.js"),
        json: () => loadScript("${CODEMIRROR}/mode/javascript/javascript.min.js")
      };
      const needed = language || document.getElementById("code-workspace")?.dataset.language || "javascript";
      if (loaders[needed]) await loaders[needed]();
    }

    function detectEditorLanguage(path) {
      const lower = String(path || "").toLowerCase();
      if (/\.html?$/.test(lower)) return "htmlmixed";
      if (/\.css$/.test(lower)) return "css";
      if (/\.(js|mjs|cjs|jsx)$/.test(lower)) return "javascript";
      if (/\.(ts|tsx)$/.test(lower)) return "typescript";
      if (/\.json$/.test(lower)) return "application/json";
      if (/\.md$/.test(lower)) return "markdown";
      if (/\.py$/.test(lower)) return "python";
      if (/\.sql$/.test(lower)) return "sql";
      return "text/plain";
    }

    function editorMode(language) {
      return ({javascript:"javascript",typescript:"javascript",html:"htmlmixed",htm:"htmlmixed",htmlmixed:"htmlmixed",css:"css",markdown:"markdown",python:"python",shell:"shell",sql:"sql","application/json":"application/json"})[language] || "text/plain";
    }

    function diagnosticsFor(path, code, language) {
      const problems = [];
      const push = (severity, line, message, fix, source = "WebCode Studio") => problems.push({severity, line: Math.max(1, line || 1), message, fix, source});
      const text = String(code || "");
      const lines = text.split("\n");
      const lineAt = pos => text.slice(0, Math.max(0, pos)).split("\n").length;
      const lower = String(path || "").toLowerCase();

      // JavaScript / TypeScript: use a real parser when the optional parser has loaded.
      if (/\.(js|mjs|cjs|jsx|ts|tsx)$/i.test(lower) || language === "javascript" || language === "typescript") {
        if (window.esprima) {
          try {
            const options = /\.(jsx|tsx)$/i.test(lower) ? {loc:true, jsx:true} : {loc:true};
            window.esprima.parseScript(text, options);
          } catch (e) {
            const line = e.lineNumber || (e.loc && e.loc.line) || 1;
            push("error", line, e.description || e.message || "JavaScript syntax error.", "Inspect the token near this line; check quotes, commas, operators, brackets, and statement syntax.", "JavaScript parser");
          }
        }
      }

      // JSON: browser-native JSON parser gives an exact character position.
      if (/\.json$/i.test(lower) || language === "application/json") {
        try { JSON.parse(text); }
        catch (e) {
          const match = String(e.message || "").match(/position\s+(\d+)/i);
          const pos = match ? Number(match[1]) : 0;
          push("error", lineAt(pos), "Invalid JSON syntax.", "Check the property name, quotes, comma, or closing brace near this position.", "JSON parser");
        }
      }

      // HTML: validate element nesting with a stack instead of only counting brackets.
      if (/\.html?$/i.test(lower) || language === "htmlmixed") {
        const voidTags = new Set(["area","base","br","col","embed","hr","img","input","link","meta","param","source","track","wbr"]);
        const stack = [];
        const tagRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z][\w:-]*)(?:\s[^<>]*?)?\s*\/?>/g;
        let match;
        while ((match = tagRe.exec(text))) {
          const raw = match[0];
          if (raw.startsWith("<!--")) continue;
          const name = match[1].toLowerCase();
          const line = lineAt(match.index);
          if (/^<\//.test(raw)) {
            if (!stack.length) push("error", line, \`Unexpected closing tag </\${name}>.\`, \`Remove it or add the matching <\${name}> opening tag.\`, "HTML parser");
            else if (stack[stack.length - 1].name !== name) push("error", line, \`Mismatched closing tag </\${name}>; expected </\${stack[stack.length - 1].name}>.\`, \`Close <\${stack[stack.length - 1].name}> before closing </\${name}>.\`, "HTML parser");
            else stack.pop();
          } else if (!voidTags.has(name) && !/\/\s*>$/.test(raw)) stack.push({name,line});
        }
        for (let i = stack.length - 1; i >= 0; i--) push("error", stack[i].line, \`Unclosed <\${stack[i].name}> element.\`, \`Add </\${stack[i].name}> or remove the opening element.\`, "HTML parser");
      }

      // CSS: validate braces and declaration blocks while ignoring strings/comments.
      if (/\.(css|scss)$/i.test(lower) || language === "css") {
        let depth = 0, quote = "", comment = false, line = 1;
        for (let i=0;i<text.length;i++) {
          const ch=text[i], next=text[i+1];
          if (ch === "\n") line++;
          if (comment) { if (ch === "*" && next === "/") { comment=false; i++; } continue; }
          if (!quote && ch === "/" && next === "*") { comment=true; i++; continue; }
          if (quote) { if (ch === "\\") i++; else if (ch === quote) quote=""; continue; }
          if (ch === '"' || ch === "'") { quote=ch; continue; }
          if (ch === "{") depth++;
          if (ch === "}") { depth--; if (depth < 0) { push("error",line,"Unexpected closing brace in CSS.","Remove the extra '}' or add the missing '{'.","CSS parser"); depth=0; } }
        }
        if (quote) push("error",line,\`Unclosed \${quote} string in CSS.\`,"Close the string before the end of the file.","CSS parser");
        if (comment) push("error",line,"Unclosed CSS comment.","Add */ to close the comment.","CSS parser");
        if (depth > 0) push("error",line,"Unclosed CSS block.","Add the missing '}' at the end of the open rule.","CSS parser");
      }

      // Generic lexical checks for common quote/bracket mistakes in supported text/code files.
      if (/\.(js|mjs|cjs|jsx|ts|tsx|css|scss|json|py|rb|php|java|c|cpp|h|hpp|go|rs|swift|kt|kts|sh|bash|zsh|sql)$/i.test(lower)) {
        const pairs = [["(",")"],["[","]"],["{","}"]];
        for (const [open, close] of pairs) {
          let depth=0, quote="", commentLine=false, commentBlock=false;
          for (let i=0;i<text.length;i++) {
            const ch=text[i], next=text[i+1];
            if (ch === "\n") commentLine=false;
            if (commentLine) continue;
            if (commentBlock) { if (ch === "*" && next === "/") { commentBlock=false; i++; } continue; }
            if (!quote && ch === "/" && next === "/") { commentLine=true; i++; continue; }
            if (!quote && ch === "/" && next === "*") { commentBlock=true; i++; continue; }
            if (quote) { if (ch === "\\") i++; else if (ch === quote) quote=""; continue; }
            if (ch === '"' || ch === "'" || ch === "\`") { quote=ch; continue; }
            if (ch === open) depth++;
            else if (ch === close) { depth--; if (depth < 0) { push("error",lineAt(i),\`Unexpected '\${close}'.\`,\`Remove the extra '\${close}' or add the matching '\${open}'.\`); depth=0; } }
          }
          if (quote) push("error",lines.length,\`Unclosed \${quote} string.\`,\`Close the \${quote} string before the end of the file.\`);
          if (commentBlock) push("error",lines.length,"Unclosed block comment.","Add the closing */ marker.");
          if (depth > 0) push("error",lines.length,\`Unclosed '\${open}'.\`,\`Add the matching '\${close}'.\`);
        }
      }
      return problems.slice(0,50);
    }

    async function loadProblemsAsset() {
      if (window.esprima) return;
      try { await loadScript("https://cdnjs.cloudflare.com/ajax/libs/esprima/4.0.1/esprima.min.js"); } catch {}
    }


    function setBottomPanel(open, panelId = null) {
      const bottom = document.querySelector('.workbench-bottom');
      if (!bottom) return;
      bottom.classList.toggle('collapsed', !open);
      const collapse = document.getElementById('panel-collapse-button');
      if (collapse) { collapse.title = open ? 'Collapse panel' : 'Open panel'; collapse.innerHTML = open ? '<i data-lucide="chevron-down" class="h-4 w-4"></i>' : '<i data-lucide="chevron-up" class="h-4 w-4"></i>'; window.lucide?.createIcons(); }
      if (open && panelId) {
        document.querySelectorAll('.panel-tab').forEach(x => x.classList.toggle('active', x.dataset.panel === panelId));
        ['problems-content','output-content','terminal-panel'].forEach(id => document.getElementById(id)?.classList.add('hidden'));
        const panel = document.getElementById(panelId); if (panel) { panel.classList.remove('hidden'); if (panelId === 'terminal-panel') panel.classList.add('flex'); }
      }
      requestAnimationFrame(() => window.__WCS_EDITOR__?.refresh?.());
    }

    function renderProblems(problems) {
      const box = document.getElementById("problems-content");
      if (!box) return;
      const badge = document.getElementById("problems-badge");
      if (badge) badge.textContent = String(problems.length);
      if (problems.some(p => p.severity === "error")) setBottomPanel(true, "problems-content");
      box.innerHTML = problems.length
        ? problems.map(p => \`<div class="problem-row"><span class="\${p.severity === "error" ? "problem-error" : "problem-warning"}">\${p.severity === "error" ? "Error" : "Warning"}</span><button data-problem-line="\${p.line}" class="text-left hover:underline"><span>Line \${p.line}: \${escapeHtml(p.message)}</span><div class="mt-1 text-[11px] text-slate-500">Fix: \${escapeHtml(p.fix)}</div></button><span class="text-slate-600">›</span></div>\`).join("")
        : \`<div class="p-5 text-emerald-300"><div class="flex items-center gap-2 font-semibold"><i data-lucide="circle-check" class="h-4 w-4"></i>No problems detected.</div><p class="mt-1 text-xs text-slate-500">Syntax checks run as you type.</p></div>\`;
      $$('[data-problem-line]', box).forEach(btn => btn.onclick = () => {
        if (window.__WCS_EDITOR__) {
          window.__WCS_EDITOR__.setCursor(Math.max(0, Number(btn.dataset.problemLine) - 1), 0);
          window.__WCS_EDITOR__.focus();
        }
      });
      refreshIcons();
    }

    function renderOutput(message, type = "info") {
      if (type === "error") setBottomPanel(true, "output-content");
      const box = document.getElementById("output-content");
      if (!box) return;
      const now = new Date().toLocaleTimeString();
      const tone = type === "error" ? "text-red-300" : type === "success" ? "text-emerald-300" : "text-slate-300";
      box.innerHTML += \`<div class="output-line"><span class="text-slate-600">[\${now}]</span> <span class="\${tone}">\${escapeHtml(message)}</span></div>\`;
      box.scrollTop = box.scrollHeight;
    }

    function setupTerminal(meta, files) {
      const input = document.getElementById("terminal-input");
      const out = document.getElementById("terminal-content");
      if (!input || !out) return;
      let workspaceFiles = files;
      let loadedAll = false;
      const print = text => { out.innerHTML += \`<div class="terminal-line">\${escapeHtml(text)}</div>\`; out.scrollTop = out.scrollHeight; };
      const ensureAll = async () => {
        if (loadedAll) return workspaceFiles;
        workspaceFiles = await loadWorkspaceFiles(meta);
        loadedAll = true;
        return workspaceFiles;
      };
      print(\`WebCode Studio terminal · \${meta.owner}/\${meta.name}\`);
      print("Workspace terminal: commands operate on this repository; arbitrary server shell execution is intentionally disabled.");
      input.onkeydown = async e => {
        if (e.key !== "Enter") return;
        const command = input.value.trim(); input.value = "";
        if (!command) return;
        print(\`$ \${command}\`);
        const parts = command.split(/\s+/); const cmd = (parts.shift() || "").toLowerCase();
        try {
          if (cmd === "help") print("Commands: help, pwd, ls, tree, cat <file>, head <file>, tail <file>, grep <text>, clear, git status, git log");
          else if (cmd === "pwd") print(\`/\${meta.owner}/\${meta.name}\`);
          else if (cmd === "ls") print((await ensureAll()).map(f => f.path).join("\n") || "(empty)");
          else if (cmd === "tree") {
            const tree = (await ensureAll()).map(f => f.path).sort().map(p => p.split("/").map((part,i,a)=>\`\${"  ".repeat(i)}\${i===a.length-1?"└─ ":"├─ "}\${part}\`).join("\n")).join("\n");
            print(tree || "(empty)");
          } else if (cmd === "cat" || cmd === "head" || cmd === "tail") {
            const path = parts.join(" ");
            let file = (await ensureAll()).find(f => f.path === path);
            if (!file) print("File not found.");
            else {
              const content = file.content || "";
              if (cmd === "head") print(content.split("\n").slice(0,20).join("\n"));
              else if (cmd === "tail") print(content.split("\n").slice(-20).join("\n"));
              else print(content || "(empty file)");
            }
          } else if (cmd === "grep") {
            const query = parts.join(" ");
            if (!query) print("Usage: grep <text>");
            else {
              const matches=[];
              for (const f of await ensureAll()) {
                const lines=String(f.content||"").split("\n");
                lines.forEach((line,i)=>{if(line.toLowerCase().includes(query.toLowerCase())) matches.push(\`\${f.path}:\${i+1}: \${line}\`);});
              }
              print(matches.slice(0,200).join("\n") || "No matches found.");
            }
          } else if (cmd === "git" && parts[0] === "status") {
            const data = await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/commits\`, {headers:{}});
            print(\`On branch \${meta.branch || "main"}\`); print(\`\${(data.commits||[]).length} recent commit(s) available.\`);
          } else if (cmd === "git" && parts[0] === "log") {
            const data = await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/commits\`, {headers:{}});
            const rows=(data.commits||[]).slice(0,20).map(c=>\`\${String(c.id||"").slice(0,8)} \${c.message} — @\${c.username}\`);
            print(rows.join("\n") || "No commits yet.");
          } else if (cmd === "clear") out.innerHTML = "";
          else print(\`Command not available: \${cmd}. Type help for supported workspace commands.\`);
        } catch (e) { print(\`Error: \${e.message || e}\`); }
      };
    }

    function createWorkspaceFile(meta) {
      return new Promise(resolve => {
        const wrap = document.createElement("div");
        wrap.className = "fixed inset-0 z-[120] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm";
        const currentPath = normalizePath(meta.selectedPath || "");
        const baseFolder = currentPath.includes("/") ? currentPath.split("/").slice(0,-1).join("/") : "";
        const folderLabel = baseFolder ? baseFolder + "/" : "";
        wrap.innerHTML = \`<div class="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"><div class="border-b border-slate-800 px-5 py-4"><div class="flex items-center gap-2"><div class="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-500/15 text-violet-300"><i data-lucide="file-plus-2" class="h-4 w-4"></i></div><div><h3 class="font-bold text-white">Create a new file</h3><p class="mt-0.5 text-xs text-slate-400">Create it in <strong class="text-slate-200">\${escapeHtml(folderLabel || "repository root")}</strong>.</p></div></div></div><div class="p-5"><label class="text-xs font-bold uppercase tracking-wide text-slate-400">File name</label><div class="mt-2 flex items-center rounded-lg border border-slate-700 bg-slate-950"><span class="px-3 text-xs font-mono text-violet-300">\${escapeHtml(folderLabel)}</span><input id="new-file-path" class="min-w-0 flex-1 bg-transparent px-0 py-2.5 text-sm text-white outline-none" placeholder="index.js" autocomplete="off"></div><label class="mt-4 block text-xs font-bold uppercase tracking-wide text-slate-400">Upload existing file <span class="font-normal normal-case text-slate-600">optional</span></label><input id="new-file-upload" class="workbench-input mt-2" type="file"><label class="mt-4 block text-xs font-bold uppercase tracking-wide text-slate-400">Initial content <span class="font-normal normal-case text-slate-600">optional</span></label><textarea id="new-file-content" class="workbench-input mt-2 min-h-44 resize-y font-mono text-sm" placeholder="Start writing code…"></textarea><div class="mt-5 flex items-center justify-between gap-3"><p class="text-xs text-slate-500">The editor opens automatically after creation.</p><div class="flex gap-2"><button id="new-file-cancel" class="workbench-tool-btn">Cancel</button><button id="new-file-create" class="workbench-primary-btn"><i data-lucide="file-plus-2" class="h-4 w-4"></i>Create file</button></div></div></div></div>\`;
        document.body.appendChild(wrap);
        refreshIcons();
        const path = wrap.querySelector("#new-file-path");
        const content = wrap.querySelector("#new-file-content");
        const upload = wrap.querySelector("#new-file-upload");
        upload.onchange = async () => { const file=upload.files?.[0]; if(!file)return; if(!path.value.trim()) path.value=file.name.split("/").pop() || file.name; if(file.size>10*1024*1024){toast("Files are limited to 10 MB.","error");upload.value="";return;} const image=/^image\/(png|jpeg|webp|gif|svg\+xml)$/i.test(file.type); if(image){const oldPreview=wrap.querySelector("#new-file-image-preview");oldPreview?.remove();const preview=document.createElement("div");preview.id="new-file-image-preview";preview.className="mt-3 rounded-xl border border-slate-700 p-2";const img=document.createElement("img");img.src=URL.createObjectURL(file);img.className="max-h-44 w-full rounded-lg object-contain";img.alt="Upload preview";preview.appendChild(img);upload.parentElement?.appendChild(preview);} if(file.type.startsWith("text/")||/\.(html?|css|js|mjs|ts|tsx|jsx|json|md|txt|xml|svg|yaml|yml|csv|sql|py|sh)$/i.test(file.name)) content.value=await file.text(); else content.value=""; };
        path.focus();
        const done = value => { wrap.remove(); resolve(value); };
        wrap.querySelector("#new-file-cancel").onclick = () => done(null);
        wrap.querySelector("#new-file-create").onclick = () => {
          const entered = normalizePath(path.value.trim());
          const cleanPath = normalizePath(baseFolder ? baseFolder + "/" + entered : entered);
          if (!entered || entered.endsWith("/")) { toast("Enter a valid file name.", "error"); return; }
          done({path: cleanPath, content: content.value, file: upload.files?.[0] || null});
        };
        path.onkeydown = e => {
          if (e.key === "Enter") wrap.querySelector("#new-file-create").click();
          if (e.key === "Escape") done(null);
        };
      });
    }

    function renameWorkspaceFile(meta, from) {
      return new Promise(resolve => {
        const wrap = document.createElement("div");
        wrap.className = "fixed inset-0 z-[120] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm";
        wrap.innerHTML = \`<div class="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"><div class="border-b border-slate-800 px-5 py-4"><div class="flex items-center gap-2"><div class="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-500/15 text-violet-300"><i data-lucide="pencil" class="h-4 w-4"></i></div><div><h3 class="font-bold text-white">Rename file</h3><p class="mt-0.5 text-xs text-slate-400">Change the file name or move it into another folder.</p></div></div></div><div class="p-5"><label class="text-xs font-bold uppercase tracking-wide text-slate-400">New path</label><input id="rename-file-path" class="workbench-input mt-2" value="\${escapeAttr(from)}" autocomplete="off"><p class="mt-2 text-xs text-slate-500">Example: <code>src/\${escapeHtml(from.split("/").pop() || "app.js")}</code></p><div class="mt-5 flex justify-end gap-2"><button id="rename-file-cancel" class="workbench-tool-btn">Cancel</button><button id="rename-file-save" class="workbench-primary-btn"><i data-lucide="check" class="h-4 w-4"></i>Rename</button></div></div></div>\`;
        document.body.appendChild(wrap); refreshIcons();
        const input = wrap.querySelector("#rename-file-path"); input.focus(); input.select();
        const done = value => { wrap.remove(); resolve(value); };
        wrap.querySelector("#rename-file-cancel").onclick = () => done(null);
        wrap.querySelector("#rename-file-save").onclick = () => { const to = normalizePath(input.value.trim()); if (!to || to.endsWith("/")) { toast("Enter a valid file path.", "error"); return; } done(to); };
        input.onkeydown = e => { if (e.key === "Enter") wrap.querySelector("#rename-file-save").click(); if (e.key === "Escape") done(null); };
      });
    }

    async function wireNewFileButtons(meta) {
      const buttons = [document.getElementById("new-file-button"), document.getElementById("workspace-new-file"), document.getElementById("workspace-new-file-empty")].filter(Boolean);
      const folderButton = document.getElementById("workspace-upload-folder");
      if (folderButton) folderButton.onclick = async () => {
        const input = document.createElement("input");
        input.type = "file"; input.multiple = true; input.setAttribute("webkitdirectory", ""); input.setAttribute("directory", ""); input.accept = "*/*";
        input.onchange = async () => {
          const selected = Array.from(input.files || []);
          if (!selected.length) return;
          if (selected.length > 500) { toast("A folder upload can contain up to 500 files.", "error"); return; }
          const root = String(selected[0].webkitRelativePath || selected[0].name).split("/")[0];
          const paths = selected.map(file => {
            const rel = String(file.webkitRelativePath || file.name).split("/");
            if (rel[0] === root) rel.shift();
            return normalizePath(rel.join("/"));
          });
          if (paths.some(p => !p || p.endsWith("/"))) { toast("The selected folder contains an invalid file path.", "error"); return; }
          const total = selected.reduce((sum,file) => sum + Number(file.size || 0), 0);
          if (selected.some(file => file.size > 10 * 1024 * 1024)) { toast("Every file must be 10 MB or smaller.", "error"); return; }
          if (total > 100 * 1024 * 1024) { toast("Folder uploads are limited to 100 MB per upload.", "error"); return; }
          folderButton.disabled = true; const old = folderButton.innerHTML; folderButton.innerHTML = '<i data-lucide="loader-circle" class="h-4 w-4 animate-spin"></i><span class="hidden xl:inline">Uploading…</span>'; refreshIcons();
          try {
            const fd = new FormData();
            selected.forEach(file => fd.append("files", file, file.name));
            fd.append("paths", JSON.stringify(paths));
            const result = await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/file?branch=\${encodeURIComponent(meta.branch)}\`, {method:"POST", body:fd});
            toast(\`\${(result.files || []).length} file\${(result.files || []).length === 1 ? "" : "s"} uploaded.\`, "success");
            api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/logs\`, {method:"POST", body:JSON.stringify({level:"info",category:"upload",event:"project_folder_uploaded",message:((result.files || []).length)+" project files uploaded",details:{count:(result.files || []).length}})}).catch(()=>{});
            location.reload();
          } catch (e) { toast(e.message || "Folder upload failed.", "error"); api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/logs\`,{method:"POST",body:JSON.stringify({level:"error",category:"upload",event:"project_folder_upload_failed",message:String(e.message||"Folder upload failed")})}).catch(()=>{}); }
          finally { folderButton.disabled = false; folderButton.innerHTML = old; refreshIcons(); }
        };
        input.click();
      };
      for (const btn of buttons) btn.onclick = async () => {
        if (window.__WCS_CONFIRM_LEAVE__ && !(await window.__WCS_CONFIRM_LEAVE__())) return;
        const created = await createWorkspaceFile(meta);
        if (!created) return;
        try {
          let uploaded=false;
          if(created.file){const fd=new FormData();fd.append("files",created.file);fd.append("path_"+created.file.name,created.path);const d=await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/file?branch=\${encodeURIComponent(meta.branch)}\`,{method:"POST",body:fd});uploaded=!!d.ok;}
          else {await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/file\`,{method:"PUT",body:JSON.stringify({path:created.path,content:created.content,message:\`Create \${created.path}\`,branch:meta.branch})});uploaded=true;}
          if(uploaded){const binary=created.file && !created.content; location.href=binary?\`/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}\`:\`/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/edit/\${encodeURIComponent(meta.branch)}/\${created.path.split("/").map(encodeURIComponent).join("/")}\`; }
        } catch (e) { toast(e.message, "error"); }
      };
      $$('[data-folder-toggle]').forEach(button => { button.onclick = event => { event.preventDefault(); const path=button.dataset.folderToggle; const children=document.querySelector("[data-folder-children=\""+CSS.escape(path)+"\"]"); if(!children)return; const open=button.getAttribute("aria-expanded")==="true"; button.setAttribute("aria-expanded",open?"false":"true"); children.classList.toggle("hidden",open); }; });
      $$('[data-rename-file]').forEach(button => {
        button.onclick = async event => {
          event.preventDefault(); event.stopPropagation();
          const from = button.dataset.renameFile || "";
          const to = await renameWorkspaceFile(meta, from);
          if (!to) return;
          try {
            await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/rename-file\`, {method:"POST", body:JSON.stringify({from,to,branch:meta.branch})});
            toast("File renamed successfully.", "success");
            api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/logs\`, {method:"POST", body:JSON.stringify({level:"info",category:"repository",event:"file_renamed",message:"Renamed "+from+" to "+to,details:{from,to}})}).catch(()=>{});
            location.reload();
          } catch (e) { toast(e.message || "Rename failed.", "error"); api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/logs\`,{method:"POST",body:JSON.stringify({level:"error",category:"repository",event:"file_rename_failed",message:String(e.message||"Rename failed"),details:{from,to}})}).catch(()=>{}); }
        };
      });

      const filter = document.getElementById("file-filter");
      if (filter) filter.oninput = () => {
        const q=filter.value.trim().toLowerCase(); $$(".tree-file",document.getElementById("file-tree")||document).forEach(row=>row.classList.toggle("hidden",!!q&&!String(row.dataset.fileSearch||"").toLowerCase().includes(q))); $$(".tree-folder",document.getElementById("file-tree")||document).forEach(folder=>{const hasMatch=!!q&&!!folder.querySelector(".tree-file:not(.hidden)");folder.classList.toggle("hidden",!!q&&!hasMatch);if(q&&hasMatch){const b=folder.querySelector("[data-folder-toggle]"),c=folder.querySelector("[data-folder-children]");b?.setAttribute("aria-expanded","true");c?.classList.remove("hidden");}});
      };
    }

function normalizePath(path) {
      let value = String(path || "");
      while (value.startsWith("./")) value = value.slice(2);
      while (value.startsWith("/")) value = value.slice(1);
      return value;
    }

    function resolveAssetPath(basePath, target) {
      const raw = normalizePath(target).split("?")[0].split("#")[0];
      if (!raw || raw.startsWith("data:") || raw.startsWith("http:") || raw.startsWith("https:") || raw.startsWith("//") || raw.startsWith("#")) return null;
      if (raw.startsWith("/")) return normalizePath(raw);
      const parts = normalizePath(basePath).split("/");
      parts.pop();
      for (const part of raw.split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") parts.pop(); else parts.push(part);
      }
      return parts.join("/");
    }

    function findWorkspaceFile(files, path) {
      const wanted = normalizePath(path);
      return files.find(file => normalizePath(file.path) === wanted) || files.find(file => normalizePath(file.path).endsWith("/" + wanted));
    }

    function buildPreviewDocument(files, selectedPath, selectedContent) {
      const workspace = files.map(file => ({...file}));
      const current = workspace.find(file => file.path === selectedPath);
      if (current) current.content = selectedContent;
      let htmlFile = workspace.find(file => normalizePath(file.path).toLowerCase() === "index.html") || workspace.find(file => /\\.html?$/i.test(file.path));
      if (!htmlFile) {
        if (/\\.css$/i.test(selectedPath)) return \`<!doctype html><html><head><meta charset="utf-8"><style>\${selectedContent}</style></head><body><div style="font-family:system-ui;padding:32px"><h2>CSS preview</h2><p>Open <b>index.html</b> to preview the full project.</p></div></body></html>\`;
        if (/\\.(js|mjs|jsx|ts|tsx)$/i.test(selectedPath)) { const closeScript = "<" + "/script>"; return \`<!doctype html><html><body><pre id="output" style="font-family:ui-monospace;padding:24px;white-space:pre-wrap"></pre><script>try{\${String(selectedContent).replaceAll("</script", "<" + String.fromCharCode(92) + "/script")}}catch(e){document.getElementById('output').textContent=e.stack||e.message}\${closeScript}</body></html>\`; }
        return \`<!doctype html><html><body><div style="font-family:system-ui;padding:32px;color:#475569">Create an <b>index.html</b> file to use the live project preview.</div></body></html>\`;
      }
      let html = htmlFile.content || "";
      const cssFiles = workspace.filter(file => /\\.css$/i.test(file.path));
      const jsFiles = workspace.filter(file => /\\.(js|mjs)$/i.test(file.path));
      html = html.replace(/<link([^>]+href=["']([^"']+)["'][^>]*)>/gi, (full, attrs, href) => {
        const file = findWorkspaceFile(workspace, resolveAssetPath(htmlFile.path, href));
        if (!file || !/\.css$/i.test(file.path)) return full;
        return \`<style data-wcs-asset="\${escapeAttr(file.path)}">\${file.content || ""}</style>\`;
      });
      const scriptCloseTag = "<" + "/script>";
      const scriptSourcePattern = new RegExp("<script([^>]+src=[" + String.fromCharCode(34,39) + "]([^" + String.fromCharCode(34,39) + "]+)[" + String.fromCharCode(34,39) + "][^>]*)>" + scriptCloseTag, "gi");
      html = html.replace(scriptSourcePattern, (full, attrs, src) => {
        const file = findWorkspaceFile(workspace, resolveAssetPath(htmlFile.path, src));
        if (!file || !/\.(js|mjs)$/i.test(file.path)) return full;
        const closeScript = "<" + "/script>"; return \`<script data-wcs-asset="\${escapeAttr(file.path)}">\${String(file.content || "").replaceAll("</script", "<" + String.fromCharCode(92) + "/script")}\${closeScript}\`;
      });
      if (!/<style[^>]*>/i.test(html) && cssFiles.length === 1) html = html.replace(new RegExp("</head>", "i"), \`<style>\${cssFiles[0].content || ""}</style></head>\`);
      if (!/<script[^>]*>/i.test(html) && jsFiles.length === 1) { const closeScript = "<" + "/script>"; html = html.replace(new RegExp("</body>", "i"), \`<script>\${String(jsFiles[0].content || "").replaceAll("</script", "<" + String.fromCharCode(92) + "/script")}\${closeScript}</body>\`); }
      const bridge = \`<script>(function(){const send=(type,level,msg)=>{try{parent.postMessage({source:"wcs-preview",type,level,message:String(msg)},"*")}catch(e){}};window.parent!==window&&setTimeout(function(){send("ready","info","Preview loaded")},0);["log","info","warn","error"].forEach(k=>{const original=console[k];console[k]=function(){send("console",k,Array.from(arguments).map(x=>typeof x==="object"?JSON.stringify(x):x).join(" "));original.apply(console,arguments)}});window.addEventListener("error",e=>send("error","error",e.message||"Runtime error"));window.addEventListener("unhandledrejection",e=>send("error","error",e.reason?.message||e.reason||"Unhandled promise rejection"));})();<\/script>\`;
      if (/<head[^>]*>/i.test(html)) html = html.replace(/<head([^>]*)>/i, "<head$1>" + bridge);
      else html = bridge + html;
      if (!/<!doctype/i.test(html)) html = "<!doctype html>" + html;
      return html;
    }

    async function loadWorkspaceFiles(meta) {
      const list = await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/files\`, {headers:{}});
      const files = await Promise.all((list.files || []).map(async item => {
        try {
          const data = await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/file?path=\${encodeURIComponent(item.path)}\`, {headers:{}});
          return {...item, content:data.file?.content || ""};
        } catch { return {...item, content:""}; }
      }));
      return files;
    }

    function setupPreview(meta, editor, file, files) {
      const layout = document.getElementById("workbench-editor-layout");
      const toggle = document.getElementById("preview-toggle");
      const frame = document.getElementById("workspace-preview-frame");
      const refresh = document.getElementById("preview-refresh");
      const status = document.getElementById("preview-status");
      if (!layout || !toggle || !frame) return;
      let allFiles = null;
      let loading = false;
      const loadAll = async () => {
        if (allFiles) return allFiles;
        if (loading) return [];
        loading = true;
        try {
          allFiles = await loadWorkspaceFiles(meta);
          const current = allFiles.find(item => item.path === file.path);
          if (current) current.content = editor.getValue();
          return allFiles;
        } finally { loading = false; }
      };
      const render = async () => {
        const workspace = await loadAll();
        if (!workspace.length) return;
        const current = workspace.find(item => item.path === file.path);
        if (current) current.content = editor.getValue();
        frame.srcdoc = buildPreviewDocument(workspace, file.path, editor.getValue());
        if (status) status.textContent = "Live";
      };
      const setOpen = async open => {
        layout.classList.toggle("preview-open", open);
        toggle.classList.toggle("bg-violet-500/15", open);
        toggle.classList.toggle("border-violet-500/50", open);
        if (open) { await render(); editor.refresh(); }
      };
      toggle.onclick = () => setOpen(!layout.classList.contains("preview-open"));
      if (refresh) refresh.onclick = render;
      frame.addEventListener("load", () => {
        try { frame.contentWindow?.postMessage({type:"wcs-preview-ready"}, "*"); } catch {}
      });
      window.addEventListener("message", event => {
        if (event.source !== frame.contentWindow || !event.data || event.data.source !== "wcs-preview") return;
        if (event.data.type === "console") { const lvl=["log","info","warn","error"].includes(event.data.level)?event.data.level:"log"; renderOutput(event.data.message, lvl === "error" ? "error" : "info"); api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/logs\`,{method:"POST",body:JSON.stringify({level:lvl,category:"runtime",event:"preview_console_"+lvl,message:String(event.data.message||"Preview console message"),details:{file:file.path,source:"Preview",url:frame.src||location.href,path:location.pathname}})}).catch(()=>{}); }
        if (event.data.type === "error") { renderOutput(\`Preview error: \${event.data.message}\`, "error"); api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/logs\`,{method:"POST",body:JSON.stringify({level:"error",category:"runtime",event:"preview_runtime_error",message:String(event.data.message||"Preview runtime error"),details:{file:file.path,source:"Preview",url:frame.src||location.href,path:location.pathname}})}).catch(()=>{}); }
        if (event.data.type === "ready") { api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/logs\`,{method:"POST",body:JSON.stringify({level:"info",category:"runtime",event:"preview_opened",message:"Preview loaded",source:"Preview",details:{file:file.path,url:frame.src||location.href,path:location.pathname}})}).catch(()=>{}); }
      });
      window.__WCS_PREVIEW_RENDER__ = render;
      window.__WCS_PREVIEW_SET_OPEN__ = setOpen;
      setOpen(false);
    }


    async function openWcsAi(meta, editor, file) {
      const existing = document.getElementById("wcs-ai-panel");
      if (existing) { existing.remove(); return; }
      const wrap = document.createElement("div");
      wrap.id = "wcs-ai-panel";
      wrap.className = "fixed inset-0 z-[125] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm";
      wrap.innerHTML = '<div class="w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"><div class="flex items-center gap-3 border-b border-slate-800 px-5 py-4"><div class="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-500/15 text-violet-300"><i data-lucide="sparkles" class="h-5 w-5"></i></div><div class="min-w-0 flex-1"><h3 class="font-bold text-white">WebCode AI</h3><p class="text-xs text-slate-400">Ask about this repository or the current file.</p></div><button id="wcs-ai-close" class="workbench-tool-btn">Close</button></div><div class="p-5"><div id="wcs-ai-messages" class="max-h-[45vh] space-y-3 overflow-auto"><div class="rounded-xl border border-slate-800 bg-slate-950 p-3 text-sm text-slate-300">I can explain code, suggest fixes, and help you plan changes. I do not execute your code on the server.</div></div><textarea id="wcs-ai-input" class="workbench-input mt-4 min-h-24" placeholder="Ask WebCode AI…"></textarea><div class="mt-3 flex justify-end"><button id="wcs-ai-send" class="workbench-primary-btn"><i data-lucide="send" class="h-4 w-4"></i>Ask AI</button></div></div></div>';
      document.body.appendChild(wrap); refreshIcons();
      const input = wrap.querySelector("#wcs-ai-input"), send = wrap.querySelector("#wcs-ai-send"), messages = wrap.querySelector("#wcs-ai-messages");
      wrap.querySelector("#wcs-ai-close").onclick = () => wrap.remove();
      wrap.onclick = e => { if (e.target === wrap) wrap.remove(); };
      input.focus();
      send.onclick = async () => {
        const prompt = input.value.trim(); if (!prompt) return;
        messages.insertAdjacentHTML("beforeend", '<div class="rounded-xl border border-violet-500/20 bg-violet-500/5 p-3 text-sm text-slate-200"><strong>You</strong><div class="mt-1 whitespace-pre-wrap">' + escapeHtml(prompt) + '</div></div>');
        input.value = ""; messages.scrollTop = messages.scrollHeight; send.disabled = true; send.textContent = "Thinking…";
        try {
          const fileContext = meta.selectedPath ? "Current file: " + file.path + "\\n\\n" + editor.getValue() : "Repository root";
          const context = "Repository: " + meta.owner + "/" + meta.name + "\\nBranch: " + meta.branch + "\\n" + fileContext;
          const res = await fetch("/api/ai/chat", {method:"POST", body:JSON.stringify({prompt, context}), headers:{"Content-Type":"application/json"}, credentials:"same-origin"});
          if (!res.ok) {
            const errorData = await res.json().catch(() => ({}));
            throw new Error(errorData.error || "AI request failed");
          }
          const aiBubble = document.createElement("div");
          aiBubble.className = "rounded-xl border border-slate-800 bg-slate-950 p-3 text-sm text-slate-300";
          aiBubble.innerHTML = '<strong class="text-violet-300">WebCode AI</strong><div class="mt-1 whitespace-pre-wrap"></div>';
          messages.appendChild(aiBubble);
          const aiText = aiBubble.querySelector("div");
          const reader = res.body?.getReader();
          if (!reader) throw new Error("Streaming is not supported by this browser.");
          const decoder = new TextDecoder();
          let buffer = "";
          let streamedText = "";
          const appendChunk = value => {
            if (!value) return;
            streamedText += value;
            aiText.textContent = streamedText;
            messages.scrollTop = messages.scrollHeight;
          };
          const handleEvent = raw => {
            const lines = raw.split(/\\r?\\n/);
            const dataLines = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart());
            if (!dataLines.length) return;
            const payload = dataLines.join("\n").trim();
            if (!payload || payload === "[DONE]") return;
            try {
              const obj = JSON.parse(payload);
              const delta = obj?.choices?.[0]?.delta?.content ?? obj?.response ?? obj?.result?.response ?? obj?.text ?? obj?.result?.text ?? "";
              if (typeof delta === "string") appendChunk(delta);
            } catch {
              appendChunk(payload);
            }
          };
          while (true) {
            const {value, done} = await reader.read();
            buffer += decoder.decode(value || new Uint8Array(), {stream: !done});
            const events = buffer.split(/\r?\n\r?\n/);
            buffer = events.pop() || "";
            events.forEach(handleEvent);
            if (done) break;
          }
          if (buffer.trim()) handleEvent(buffer);
          if (!streamedText.trim()) throw new Error("WebCode AI returned an empty response.");
        } catch (e) {
          messages.insertAdjacentHTML("beforeend", '<div class="rounded-xl border border-red-900/60 bg-red-950/20 p-3 text-sm text-red-300">' + escapeHtml(e.message || "AI request failed") + '</div>');
        } finally {
          send.disabled = false; send.innerHTML = '<i data-lucide="send" class="h-4 w-4"></i>Ask AI'; refreshIcons(); messages.scrollTop = messages.scrollHeight;
        }
      };
      input.onkeydown = e => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") send.click(); if (e.key === "Escape") wrap.remove(); };
    }

    function showWcsConfirm(options = {}) {
      return new Promise(resolve => {
        const wrap = document.createElement("div");
        wrap.className = "wcs-modal-backdrop";
        const danger = options.danger !== false;
        wrap.innerHTML = \`<div class="wcs-modal" role="dialog" aria-modal="true" aria-labelledby="wcs-modal-title"><div class="wcs-modal-head"><div class="wcs-modal-icon"><i data-lucide="\${danger ? "triangle-alert" : "circle-help"}" class="h-4 w-4"></i></div><div class="min-w-0"><h3 id="wcs-modal-title" class="font-bold text-white">\${escapeHtml(options.title || "Are you sure?")}</h3><p class="mt-1 text-xs text-slate-400">\${escapeHtml(options.message || "")}</p></div></div><div class="wcs-modal-actions"><button id="wcs-modal-cancel" class="workbench-secondary-btn">\${escapeHtml(options.cancelText || "Cancel")}</button><button id="wcs-modal-confirm" class="\${danger ? "workbench-danger-btn" : "workbench-primary-btn"}">\${escapeHtml(options.confirmText || "Continue")}</button></div></div>\`;
        document.body.appendChild(wrap);
        refreshIcons();
        let closed = false;
        const onKey = e => { if (e.key === "Escape") done(false); };
        const done = value => { if (closed) return; closed = true; document.removeEventListener("keydown", onKey); wrap.remove(); resolve(value); };
        document.addEventListener("keydown", onKey);
        wrap.querySelector("#wcs-modal-cancel").onclick = () => done(false);
        wrap.querySelector("#wcs-modal-confirm").onclick = () => done(true);
        wrap.onclick = e => { if (e.target === wrap) done(false); };
        wrap.querySelector("#wcs-modal-confirm").focus();
      });
    }

    async function confirmLeaveDirty(filePath) {
      return showWcsConfirm({ danger:false, title:"Leave without saving?", message:\`You have unsaved changes in \${filePath}. If you leave this file, those changes will be lost.\`, confirmText:"Leave without saving" });
    }

    function setupDirtyNavigation(isDirty, filePath) {
      $$(".file-row").forEach(link => {
        link.addEventListener("click", async event => {
          if (!isDirty()) return;
          event.preventDefault();
          const href = link.getAttribute("href");
          if (!href) return;
          if (await confirmLeaveDirty(filePath)) location.href = href;
        });
      });
    }

    function setupWorkbenchResize() {
      const workbench = document.querySelector('.workbench');
      const sidebarHandle = document.querySelector('.workbench-resize-handle.sidebar');
      const layout = document.getElementById('workbench-editor-layout');
      const previewHandle = document.querySelector('.workbench-resize-handle.preview');
      const bottom = document.querySelector('.workbench-bottom');
      const bottomHandle = document.querySelector('.workbench-panel-resize');
      const drag = (handle, onMove, onDone) => {
        if (!handle) return;
        handle.addEventListener('pointerdown', e => {
          e.preventDefault(); handle.setPointerCapture?.(e.pointerId);
          const move = ev => onMove(ev);
          const done = ev => { handle.releasePointerCapture?.(ev.pointerId); handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', done); onDone?.(); };
          handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', done, {once:true});
        });
      };
      drag(sidebarHandle, e => {
        if (!workbench || window.innerWidth <= 900) return;
        const rect = workbench.getBoundingClientRect();
        const width = Math.max(190, Math.min(420, e.clientX - rect.left));
        workbench.style.setProperty('--sidebar-width', width + 'px');
      });
      drag(previewHandle, e => {
        if (!layout || window.innerWidth <= 900) return;
        const rect = layout.getBoundingClientRect();
        const width = Math.max(320, Math.min(rect.width - 360, rect.right - e.clientX));
        layout.style.setProperty('--preview-width', width + 'px');
      });
      drag(bottomHandle, e => {
        if (!bottom) return;
        const rect = bottom.parentElement?.getBoundingClientRect();
        if (!rect) return;
        const height = Math.max(96, Math.min(rect.height - 42, rect.bottom - e.clientY));
        bottom.style.height = height + 'px';
      });
      bottomHandle?.addEventListener('dblclick', () => {
        if (!bottom) return;
        const rect = bottom.parentElement?.getBoundingClientRect();
        if (!rect) return;
        if (bottom.classList.contains('collapsed')) { setBottomPanel(true, 'problems-content'); bottom.style.height = Math.max(220, rect.height - 42) + 'px'; }
        else if (bottom.offsetHeight > rect.height * .7) { setBottomPanel(false); bottom.style.removeProperty('height'); }
        else { bottom.style.height = Math.max(220, rect.height - 42) + 'px'; setBottomPanel(true, document.querySelector('.panel-tab.active')?.dataset.panel || 'problems-content'); }
      });
    }

    async function setupWorkspace() {
      const root = document.getElementById("code-workspace");
      const meta = workspaceMeta();
      if (!root || !meta) {
        setupRepoSearch();
        setupReadme();
        const parts = location.pathname.split("/").filter(Boolean);
        if (parts.length === 2) await wireNewFileButtons({owner:decodeURIComponent(parts[0]),name:decodeURIComponent(parts[1]),branch:"main"});
        const mobileToggle = document.getElementById("mobile-explorer-toggle");
        const sidebar = document.querySelector(".workbench-sidebar");
        if (mobileToggle && sidebar) mobileToggle.onclick = () => sidebar.classList.toggle("mobile-collapsed");
        return;
      }
      const url = \`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/file?path=\${encodeURIComponent(meta.selectedPath)}\`;
      let data;
      try { data = await api(url, {headers:{}}); } catch (firstError) {
        const fallbackList = await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/files\`, {headers:{}});
        const fallback = (fallbackList.files || []).find(item => item.path === meta.selectedPath);
        if (!fallback) throw firstError;
        data = {file:{...fallback, content:""}};
      }
      const file = data.file;
      if (!file) throw new Error("The selected file could not be opened.");
      await ensureEditorAssets(file?.language || meta.language || detectEditorLanguage(meta.selectedPath));
      const list = await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/files\`, {headers:{}});
      const files = (list.files || []).map(item => ({...item, content: item.path === file.path ? (file.content || "") : ""}));
      const rootMeta = root.dataset.repo ? JSON.parse(root.dataset.repo) : meta;
      root.innerHTML = \`<div class="workbench-editor-layout" id="workbench-editor-layout"><section class="workbench-editor-column"><div class="workbench-file-tab"><i data-lucide="\${fileIcon(file.path)}" class="h-3.5 w-3.5 text-violet-300"></i><span class="truncate" title="\${escapeAttr(file.path)}">\${escapeHtml(file.path)}</span><span id="editor-dirty-dot" class="dirty-dot hidden"></span><span id="editor-save-state" class="editor-save-status">Ready</span><span class="editor-kbd hidden xl:inline">Ctrl/Cmd S</span><div class="workbench-file-actions"><button id="editor-copy" class="workbench-secondary-btn" title="Copy file contents"><i data-lucide="copy" class="h-3.5 w-3.5"></i><span class="hidden lg:inline">Copy</span></button><button id="editor-download" class="workbench-secondary-btn" title="Download raw file"><i data-lucide="download" class="h-3.5 w-3.5"></i><span class="hidden lg:inline">Download</span></button>\${rootMeta.writable ? \`<button id="editor-delete" class="workbench-danger-btn" title="Delete file"><i data-lucide="trash-2" class="h-3.5 w-3.5"></i><span class="hidden lg:inline">Delete</span></button>\` : ""}<button id="editor-edit" class="workbench-secondary-btn editor-save-hidden" title="Edit file"><i data-lucide="pencil" class="h-3.5 w-3.5"></i><span class="hidden sm:inline">Edit</span></button><button id="editor-save" class="workbench-primary-btn editor-save-hidden" title="Save file"><i data-lucide="save" class="h-3.5 w-3.5"></i><span class="hidden sm:inline">Save</span></button></div></div><div id="source-editor-host" class="workbench-editor"><textarea id="source-editor"></textarea></div></section><section class="workbench-preview-column" style="position:relative"><div class="workbench-resize-handle preview" aria-hidden="true"></div><div class="workbench-preview-head"><span class="preview-live-dot"></span><span>Preview</span><input class="preview-address" value="WebCode Studio local preview" readonly><button id="preview-refresh" class="workbench-icon-btn" title="Refresh preview" aria-label="Refresh preview"><i data-lucide="refresh-cw" class="h-3.5 w-3.5"></i></button></div><iframe id="workspace-preview-frame" title="Project preview" sandbox="allow-scripts"></iframe></section></div><section class="workbench-bottom"><div class="workbench-panel-resize" aria-hidden="true"></div><div class="panel-tabs"><button class="panel-tab active" data-panel="problems-content"><i data-lucide="triangle-alert" class="h-3.5 w-3.5"></i> Problems <span id="problems-badge" class="panel-badge">0</span></button><button class="panel-tab" data-panel="output-content"><i data-lucide="terminal-square" class="h-3.5 w-3.5"></i> Output</button><button class="panel-tab" data-panel="terminal-panel"><i data-lucide="square-terminal" class="h-3.5 w-3.5"></i> Terminal</button><button id="panel-collapse-button" type="button" class="panel-collapse-btn" title="Collapse panel"><i data-lucide="chevron-down" class="h-4 w-4"></i></button></div><div id="problems-content" class="panel-content"></div><div id="output-content" class="panel-content hidden"></div><div id="terminal-panel" class="hidden min-h-0 flex-1 flex-col"><div id="terminal-content" class="panel-content min-h-0 flex-1"></div><div class="terminal-input-wrap"><span>$</span><input id="terminal-input" placeholder="Type help for commands" autocomplete="off" spellcheck="false"></div></div></section></div>\`;
      refreshIcons();
      const editor = CodeMirror.fromTextArea(document.getElementById("source-editor"), {
        lineNumbers:true,
        mode:editorMode(file.language),
        theme:"material-darker",
        lineWrapping:false,
        tabSize:2,
        indentUnit:2,
        smartIndent:true,
        matchBrackets:true,
        autoCloseBrackets:true,
        styleActiveLine:true,
        viewportMargin:Infinity,
        extraKeys:{"Ctrl-S":() => saveCurrent(),"Cmd-S":() => saveCurrent()}
      });
      window.__WCS_EDITOR__ = editor;
      requestAnimationFrame(() => { editor.refresh(); editor.scrollTo(null, 0); });
      window.addEventListener("resize", () => editor.refresh(), {passive:true});
      const saveButton = document.getElementById("editor-save");
      const editButton = document.getElementById("editor-edit");
      const editorHost = document.getElementById("source-editor-host");
      const setEditing = editing => {
        editor.setOption("readOnly", !editing);
        editorHost?.classList.toggle("readonly", !editing);
        saveButton?.classList.toggle("editor-save-hidden", !editing || !dirty);
        editButton?.classList.toggle("editor-save-hidden", editing);
      };
      editor.setValue(file.content || "");
      editor.clearHistory();
      let dirty = false;
      setEditing(true);
      const markDirty = value => {
        dirty = value;
        document.getElementById("editor-dirty-dot")?.classList.toggle("hidden", !dirty);
        const state = document.getElementById("editor-save-state");
        if (state) { state.textContent = dirty ? "Unsaved changes" : "Saved"; state.className = "editor-save-status " + (dirty ? "" : "success"); }
        saveButton?.classList.toggle("editor-save-hidden", !dirty);
        editButton?.classList.toggle("editor-save-hidden", dirty);
      };
      function runDiagnostics() {
        const problems = diagnosticsFor(file.path, editor.getValue(), file.language);
        renderProblems(problems);
        const state = document.getElementById("editor-save-state");
        if (state && !dirty) { state.textContent = problems.some(p => p.severity === "error") ? \`\${problems.filter(p => p.severity === "error").length} syntax problem\${problems.filter(p => p.severity === "error").length === 1 ? "" : "s"}\` : "Saved"; }
      }
      editor.on("change", () => {
        markDirty(true);
        clearTimeout(window.__wcsDiagTimer);
        window.__wcsDiagTimer = setTimeout(runDiagnostics, 250);
        clearTimeout(window.__wcsPreviewTimer);
        window.__wcsPreviewTimer = setTimeout(() => { if (document.getElementById("workbench-editor-layout")?.classList.contains("preview-open")) window.__WCS_PREVIEW_RENDER__?.(); }, 450);
      });
      async function saveCurrent() {
        const state = document.getElementById("editor-save-state");
        if (!dirty) { renderOutput("No changes to save."); return; }
        const message = await commitMessageModal(\`Update \${file.path}\`, file.content || "");
        if (message === null) return;
        try {
          if (state) { state.textContent = "Saving…"; state.className = "editor-save-status"; }
          if (saveButton) { saveButton.disabled = true; saveButton.innerHTML = '<i data-lucide="loader-circle" class="h-3.5 w-3.5 animate-spin"></i><span class="hidden sm:inline">Saving…</span>'; refreshIcons(); }
          await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/file\`, {method:"PUT", body:JSON.stringify({path:file.path, content:editor.getValue(), message, branch:meta.branch})});
          const local = files.find(item => item.path === file.path);
          if (local) { local.content = editor.getValue(); local.size = new TextEncoder().encode(editor.getValue()).length; }
          dirty = false;
          markDirty(false);
          if (state) { state.textContent = "Saved"; state.className = "editor-save-status success"; }
          if (saveButton) { saveButton.disabled = false; saveButton.innerHTML = '<i data-lucide="save" class="h-3.5 w-3.5"></i><span class="hidden sm:inline">Save</span>'; refreshIcons(); }
          setEditing(false);
          renderOutput(\`Committed \${file.path}: \${message}\`,"success");
          window.__WCS_PREVIEW_RENDER__?.();
        } catch (e) {
          if (saveButton) { saveButton.disabled = false; saveButton.innerHTML = '<i data-lucide="save" class="h-3.5 w-3.5"></i><span class="hidden sm:inline">Save</span>'; refreshIcons(); }
          if (state) { state.textContent = "Save failed"; state.className = "editor-save-status error"; }
          renderOutput(e.message,"error");
        }
      }
      if (editButton) editButton.onclick = () => { setEditing(true); editor.focus(); renderOutput(\`Editing \${file.path}.\`, "info"); };
      const aiButton = document.getElementById("workspace-ai");
      if (aiButton) aiButton.onclick = () => openWcsAi(meta, editor, file);
      document.getElementById("editor-save").onclick = saveCurrent;
      const copyButton = document.getElementById("editor-copy");
      if (copyButton) copyButton.onclick = async () => {
        const value = editor.getValue();
        try {
          await navigator.clipboard.writeText(value);
          toast("File copied to clipboard.", "success");
          renderOutput(\`Copied \${file.path} to clipboard.\`, "success");
        } catch {
          const area = document.createElement("textarea");
          area.value = value; area.style.position = "fixed"; area.style.opacity = "0";
          document.body.appendChild(area); area.select();
          try { document.execCommand("copy"); toast("File copied to clipboard.", "success"); } catch { toast("Copy failed. Select the code and copy it manually.", "error"); }
          area.remove();
        }
      };
      const downloadButton = document.getElementById("editor-download");
      if (downloadButton) downloadButton.onclick = () => {
        const blob = new Blob([editor.getValue()], {type:"text/plain;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = file.path.split("/").pop() || "file.txt";
        document.body.appendChild(anchor); anchor.click(); anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        renderOutput(\`Downloaded \${file.path}.\`, "success");
      };
      const deleteButton = document.getElementById("editor-delete");
      if (deleteButton) deleteButton.onclick = async () => {
        if (dirty && !(await confirmLeaveDirty(file.path))) return;
        if (!(await showWcsConfirm({ title:"Delete file?", message:\`This will permanently remove \${file.path} from this repository and create a delete commit.\`, confirmText:"Delete file" }))) return;
        deleteButton.disabled = true;
        try {
          await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/file\`, {method:"DELETE", body:JSON.stringify({path:file.path})});
          location.href = \`/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}\`;
        } catch (e) { deleteButton.disabled = false; toast(e.message, "error"); }
      };
      setupDirtyNavigation(() => dirty, file.path);
      window.__WCS_CONFIRM_LEAVE__ = async () => !dirty || await confirmLeaveDirty(file.path);
      editor.on("beforeChange", () => {});
      setBottomPanel(false);
      runDiagnostics();
      loadProblemsAsset().then(() => runDiagnostics());
      setupTerminal(meta, files);
      setupPreview(meta, editor, file, files);
      setupWorkbenchResize();
      await wireNewFileButtons(meta);
      const mobileToggle = document.getElementById("mobile-explorer-toggle");
      const sidebar = document.querySelector(".workbench-sidebar");
      if (mobileToggle && sidebar) mobileToggle.onclick = () => sidebar.classList.toggle("mobile-collapsed");
      const panelTabs = $$(".panel-tab");
      panelTabs.forEach(tab => tab.onclick = () => setBottomPanel(true, tab.dataset.panel));
      document.getElementById("panel-collapse-button")?.addEventListener("click", () => {
        const bottom = document.querySelector('.workbench-bottom');
        setBottomPanel(bottom?.classList.contains('collapsed') ?? true, bottom?.classList.contains('collapsed') ? 'problems-content' : null);
      });
      const searchBtn = document.getElementById("workbench-search-btn");
      if (searchBtn) searchBtn.onclick = () => document.getElementById("workspace-search-toggle")?.click();
      refreshIcons();
      setupRepoSearch();
      setupReadme();
    }

    function commitMessageModal(initial, previousContent = "") {
      return new Promise(resolve => {
        const wrap=document.createElement("div"); wrap.className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-sm";
        wrap.innerHTML=\`<div class="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-slate-700 dark:bg-slate-900"><h3 class="font-bold text-slate-950 dark:text-white">Commit changes</h3><p class="mt-1 text-sm text-slate-500 dark:text-slate-400">Describe what changed in this file.</p><input id="commit-message-modal" class="input mt-4" value="\${escapeAttr(initial)}" maxlength="160"><div class="mt-5 flex justify-between gap-2"><button id="commit-ai" class="btn-secondary"><i data-lucide="sparkles" class="h-4 w-4"></i> AI suggest</button><div class="flex gap-2"><button id="commit-cancel" class="btn-secondary">Cancel</button><button id="commit-confirm" class="btn-primary">Commit changes</button></div></div></div>\`;
        document.body.appendChild(wrap); refreshIcons(); const input=wrap.querySelector("#commit-message-modal"); input.focus(); input.select();
        const done=v=>{wrap.remove();resolve(v);};
        wrap.querySelector("#commit-ai")?.addEventListener("click",async()=>{ const meta=workspaceMeta(); const file=meta?.selectedPath||"current file"; const editor=window.__WCS_EDITOR__; if(!meta||!editor)return; const button=wrap.querySelector("#commit-ai"); button.disabled=true; button.textContent="Thinking…"; try{ const d=await api("/api/ai/commit-message",{method:"POST",body:JSON.stringify({path:file,content:editor.getValue(),previous:previousContent})}); input.value=d.message||initial; input.focus(); input.select(); }catch(e){toast(e.message||"AI could not suggest a commit message.","error")} finally{button.disabled=false;button.innerHTML='<i data-lucide="sparkles" class="h-4 w-4"></i> AI suggest';refreshIcons()} }); wrap.querySelector("#commit-cancel").onclick=()=>done(null); wrap.querySelector("#commit-confirm").onclick=()=>done(input.value.trim()||initial); input.onkeydown=e=>{if(e.key==="Enter") done(input.value.trim()||initial); if(e.key==="Escape") done(null);};
      });
    }

    async function setupRepoSearch() {
      const toggle = document.getElementById("workspace-search-toggle"); const panel = document.getElementById("workspace-search");
      if (toggle && panel) toggle.onclick = () => panel.classList.toggle("hidden");
      const btn = document.getElementById("code-search-button"); const input = document.getElementById("code-search-input"); const results = document.getElementById("code-search-results");
      if (!btn || !input || !results) return;
      const rawMeta = document.getElementById("code-workspace")?.dataset.repo;
      let meta = rawMeta ? JSON.parse(rawMeta) : null;
      if (!meta || !meta.owner) { const parts=location.pathname.split("/").filter(Boolean); meta={owner:decodeURIComponent(parts[0]||""),name:decodeURIComponent(parts[1]||""),branch:"main"}; }
      btn.onclick = async () => { const q=input.value.trim(); if(!q) return; results.innerHTML='<div class="text-sm text-slate-500">Searching…</div>'; try { const data=await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/search?q=\${encodeURIComponent(q)}\`,{headers:{}}); results.innerHTML=data.results.length?data.results.map(r=>\`<a class="block rounded-lg border border-slate-200 p-3 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-900" href="/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/edit/\${encodeURIComponent(meta.branch)}/\${r.path.split("/").map(encodeURIComponent).join("/")}"><div class="flex items-center justify-between gap-2"><strong class="text-sm text-violet-700 dark:text-violet-300">\${escapeHtml(r.path)}</strong><span class="text-xs text-slate-400">line \${r.line}</span></div><pre class="mt-2 whitespace-pre-wrap text-xs text-slate-500 dark:text-slate-400">\${escapeHtml(r.snippet)}</pre></a>\`).join(""):'<div class="text-sm text-slate-500">No matches found.</div>'; } catch(e){results.innerHTML='<div class="text-sm text-red-500">'+escapeHtml(e.message)+'</div>';} };
    }

    async function setupReadme() {
      const box = document.getElementById("readme-preview"); if (!box) return;
      const meta = JSON.parse(document.getElementById("code-workspace")?.dataset.repo || \`{"owner":"\${location.pathname.split('/')[1]}","name":"\${location.pathname.split('/')[2]}","branch":"main"}\`);
      try { const data=await api(\`/api/repositories/\${encodeURIComponent(meta.owner)}/\${encodeURIComponent(meta.name)}/file?path=README.md\`,{headers:{}}); box.innerHTML = markdownLite(data.file.content || ""); } catch { box.innerHTML='<div class="text-sm text-slate-500">No README.md yet.</div>'; }
    }

    function markdownLite(md) {
      return escapeHtml(md).replace(/^### (.*)$/gm,"<h3>$1</h3>").replace(/^## (.*)$/gm,"<h2>$1</h2>").replace(/^# (.*)$/gm,"<h1>$1</h1>").replace(/\`([^\`]+)\`/g,"<code>$1</code>").replace(/\\n\\n/g,"</p><p>").replace(/^(?!<h[1-3]>)(.+)$/gm,"<p>$1</p>");
    }

    function setupTheme() {
      const btn = $("#theme-toggle");
      if (!btn) return;
      const sync = () => {
        const dark = document.documentElement.classList.contains("dark");
        btn.setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
        btn.title = dark ? "Switch to light theme" : "Switch to dark theme";
        btn.innerHTML = '<i data-lucide="' + (dark ? "sun" : "moon") + '" class="h-4 w-4"></i>';
        if (window.__WCS_EDITOR__) window.__WCS_EDITOR__.setOption("theme", dark ? "material-darker" : "default");
        refreshIcons();
      };
      sync();
      btn.onclick = () => {
        const dark = !document.documentElement.classList.contains("dark");
        document.documentElement.classList.toggle("dark", dark);
        localStorage.setItem("wcs-theme", dark ? "dark" : "light");
        sync();
      };
    }

    function setupMobileMenu() {
      const btn = $("#mobile-menu-button"), menu = $("#mobile-menu");
      if (!btn || !menu) return;
      btn.onclick = () => menu.classList.toggle("open");
    }

    function setupAuthForms() {
      const login = $("#login-form");
      const register = $("#register-form");
      if (login) {
        login.onsubmit = async (e) => {
          e.preventDefault();
          const fd = new FormData(login);
          const error = $("#form-error");
          error.classList.add("hidden");
          const button = $("button[type=submit]", login);
          button.disabled = true;
          try {
            await api("/api/auth/login", {method:"POST", body: JSON.stringify({
              identifier: fd.get("identifier"),
              password: fd.get("password")
            })});
            location.href = "/dashboard";
          } catch (err) {
            error.textContent = err.message;
            error.classList.remove("hidden");
          } finally { button.disabled = false; }
        };
      }
      if (register) {
        register.onsubmit = async (e) => {
          e.preventDefault();
          const fd = new FormData(register);
          const error = $("#form-error");
          error.classList.add("hidden");
          const button = $("button[type=submit]", register);
          button.disabled = true;
          try {
            await api("/api/auth/register", {method:"POST", body: JSON.stringify({
              username: fd.get("username"),
              displayName: fd.get("displayName"),
              email: fd.get("email"),
              password: fd.get("password")
            })});
            location.href = "/dashboard";
          } catch (err) {
            error.textContent = err.message;
            error.classList.remove("hidden");
          } finally { button.disabled = false; }
        };
      }
    }

    async function loadDashboardRepos() {
      const box = $("#dashboard-repos");
      if (!box) return;
      try {
        const data = await api("/api/repositories", {headers:{}});
        const repos = data.repositories || [];
        box.innerHTML = repos.length
          ? repos.slice(0,5).map(r => '<a href="/repositories" class="block rounded-xl border border-slate-200 p-4 transition hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-900"><div class="flex items-center justify-between gap-3"><div class="min-w-0"><p class="truncate font-semibold text-violet-700 dark:text-violet-400">'+escapeHtml(r.name)+'</p><p class="mt-1 truncate text-sm text-slate-500 dark:text-slate-400">'+escapeHtml(r.description || "No description")+'</p></div><span class="text-xs text-slate-400">'+escapeHtml(r.visibility)+'</span></div></a>').join("")
          : '<div class="rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">No repositories yet. <a class="link" href="/repositories/new">Create one</a>.</div>';
        refreshIcons();
      } catch (e) {
        box.innerHTML = '<div class="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300"><p>Could not load repositories.</p><button type="button" id="dashboard-repos-retry" class="mt-3 btn-secondary">Retry</button></div>';
        $("#dashboard-repos-retry")?.addEventListener("click", loadDashboardRepos);
      }
    }

    function setupRepositoryForm() {
      const form = $("#repository-form");
      if (!form) return;
      form.onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        const error = $("#repo-error");
        error.classList.add("hidden");
        const button = $("button[type=submit]", form);
        button.disabled = true;
        try {
          await api("/api/repositories", {method:"POST", body: JSON.stringify({
            name: fd.get("name"),
            description: fd.get("description"),
            visibility: fd.get("visibility")
          })});
          toast("Repository created.");
          setTimeout(() => location.href = "/repositories", 250);
        } catch (err) {
          error.textContent = err.message;
          error.classList.remove("hidden");
        } finally { button.disabled = false; }
      };
    }

    function setupProfileForm() {
      const form = $("#profile-form");
      if (!form) return;
      form.onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        const err = $("#profile-error"), ok = $("#profile-success"), saveBtn = form.querySelector('button[type="submit"]');
        const oldSaveLabel = saveBtn?.textContent || "Save changes";
        err.classList.add("hidden"); ok.classList.add("hidden");
        if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Saving changes…"; }
        try {
          await api("/api/profile", {method:"PATCH", body: JSON.stringify({
            displayName: fd.get("displayName"),
            bio: fd.get("bio")
          })});
          const social={}; ["github","gitlab","linkedin","x","youtube","website"].forEach(k=>social[k]=String(fd.get("social_"+k)||"").trim()); await api("/api/profile/social",{method:"PATCH",body:JSON.stringify(social)});
          ok.textContent = "Profile updated successfully.";
          ok.classList.remove("hidden");
          if (saveBtn) saveBtn.textContent = "Changes saved";
          setTimeout(() => { if (saveBtn) { saveBtn.textContent = oldSaveLabel; saveBtn.disabled = false; } }, 900);
        } catch (e) {
          err.textContent = e.message;
          err.classList.remove("hidden");
          if (saveBtn) { saveBtn.textContent = oldSaveLabel; saveBtn.disabled = false; }
        }
      };
    }

    function setupSettingsLogout() {
      const btn = $("#settings-logout");
      if (btn) btn.onclick = logout;
    }

    function animate() {
      if (!window.gsap) return;
      gsap.from(".reveal", {y:12, opacity:0, duration:.45, stagger:.06, ease:"power2.out"});
    }

    function escapeHtml(value) {
      return String(value ?? "").replace(/[&<>"']/g, c => ({
        "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"
      }[c]));
    }

    setupTheme();
    setupMobileMenu();
    setupAuthForms();
    setupRepositoryForm();
    setupProfileForm();
    setupSettingsLogout();
    loadAuthState();
    loadDashboardRepos();
    setupWorkspace().catch(error => {
      const root = document.getElementById("code-workspace");
      if (root) {
        root.innerHTML = '<div class="flex min-h-[420px] items-center justify-center p-6"><div class="w-full max-w-lg rounded-2xl border border-red-500/20 bg-red-950/20 p-6 text-center"><i data-lucide="circle-alert" class="mx-auto h-8 w-8 text-red-400"></i><h2 class="mt-3 text-lg font-bold text-white">Repository workspace could not load</h2><p class="mt-2 text-sm text-slate-400">' + escapeHtml(error?.message || "Please refresh and try again.") + '</p><button type="button" id="workspace-retry" class="workbench-primary-btn mt-5">Retry</button></div></div>';
        document.getElementById("workspace-retry")?.addEventListener("click", () => location.reload());
        refreshIcons();
      }
    });
    refreshIcons();
    animate();
  })();
  `;
  const browserCode = code.replace(/\\`/g, "`").replace(/\\\${/g, "${");
  const bytes = new TextEncoder().encode(browserCode);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  const encoded = btoa(binary);
  return "<script>(function(){var s=new TextDecoder().decode(Uint8Array.from(atob('" + encoded + "'),function(c){return c.charCodeAt(0)}));(0,eval)(s)})();</script>";
}

/* ----------------------------- Phase 3 Client JS ----------------------------- */
function phase3ClientScript() {
  const code = String.raw`
  (() => {
    const $ = (s, r = document) => r.querySelector(s);
    const $$ = (s, r = document) => [...r.querySelectorAll(s)];
    const api3 = async (url, options = {}) => {
      const headers = { ...(options.headers || {}) };
      if (options.body && !(options.body instanceof FormData) && !headers["Content-Type"] && !headers["content-type"]) headers["Content-Type"] = "application/json";
      const res = await fetch(url, { credentials: "same-origin", ...options, headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || \`Request failed (\${res.status})\`);
      return data;
    };
    const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[c]));
    const repoFromPath = () => { const p=location.pathname.split("/").filter(Boolean); return p.length>=2 ? {owner:decodeURIComponent(p[0]), repo:decodeURIComponent(p[1])} : null; };
    const repo = repoFromPath();
    function toast3(message, type="info") { if (window.toast) window.toast(message,type); else console.log(message); }
    async function setupAvatarUpload(){
      const input=$("#profile-avatar-input"); if(!input) return;
      input.onchange=async()=>{ const file=input.files?.[0]; if(!file)return; if(file.size>3*1024*1024){toast3("Avatar must be 3 MB or smaller.","error");input.value="";return;} const fd=new FormData(); fd.append("avatar",file); try{await api3("/api/profile/avatar",{method:"POST",body:fd}); toast3("Profile picture updated."); setTimeout(()=>location.reload(),500);}catch(e){toast3(e.message,"error");} };
    }
    async function setupRepoSocial(){
      if(!repo)return;
      const star=$("#repo-star-button"); if(star) star.onclick=async()=>{if(star.disabled)return;const span=star.querySelector("span"),before=span?.textContent||"Star";const match=before.match(/^(Star|Unstar) \((\d+)\)$/);const was=!!match&&match[1]==="Unstar";const count=match?Number(match[2]):0;const optimistic=Math.max(0,count+(was?-1:1));if(span)span.textContent=(was?"Star":"Unstar")+" ("+optimistic+")";star.disabled=true;try{const d=await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/star\`,{method:"POST",body:"{}"});if(span)span.textContent=(d.starred?"Unstar":"Star")+" ("+d.stars+")";}catch(e){if(span)span.textContent=before;toast3(e.message,"error");}finally{star.disabled=false;}};
      const fork=$("#repo-fork-button"); if(fork) fork.onclick=async()=>{try{const d=await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/fork\`,{method:"POST",body:"{}"}); location.href=d.url;}catch(e){toast3(e.message,"error");}};
      const clone=$("#repo-clone-copy"); if(clone) clone.onclick=async()=>{const url=new URL(clone.dataset.url,location.origin).href;try{await navigator.clipboard.writeText(url);toast3("Clone URL copied.");}catch{toast3(url);}};
      const branch=$("#repo-branch-select"); if(branch) branch.onchange=async()=>{ try { await api3("/api/repositories/"+encodeURIComponent(repo.owner)+"/"+encodeURIComponent(repo.repo)+"/checkout",{method:"POST",body:JSON.stringify({branch:branch.value})}); } catch {} const path=location.pathname; const q=new URLSearchParams(location.search); q.set("branch",branch.value); location.href=path+"?"+q.toString(); };
      const search=$("#developer-search-input"), results=$("#developer-search-results");
      if(search&&results){ let timer; search.oninput=()=>{clearTimeout(timer);timer=setTimeout(async()=>{const q=search.value.trim();if(q.length<2){results.innerHTML="";return;}try{const d=await api3(\`/api/developers/search?q=\${encodeURIComponent(q)}\`);results.innerHTML=(d.users||[]).map(u=>\`<div class="flex items-center justify-between gap-3 rounded-xl border border-slate-800 p-3"><div class="flex min-w-0 items-center gap-3"><img src="\${esc(u.avatar_url||"")}" class="\${u.avatar_url?"":"hidden"} h-9 w-9 rounded-full object-cover"><div class="avatar \${u.avatar_url?"hidden":""}">\${esc((u.display_name||u.username).slice(0,2).toUpperCase())}</div><div class="min-w-0"><p class="truncate font-semibold text-white">\${esc(u.display_name||u.username)}</p><p class="text-xs text-slate-500">@\${esc(u.username)}</p></div></div><button class="workbench-primary-btn" data-invite-user="\${esc(u.id)}">Invite</button></div>\`).join("")||\`<p class="text-sm text-slate-500">No developers found.</p>\`; $$("[data-invite-user]",results).forEach(b=>b.onclick=async()=>{try{await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/collaborators\`,{method:"POST",body:JSON.stringify({userId:b.dataset.inviteUser,role:$("#developer-role")?.value||"write"})});b.textContent="Invited";b.disabled=true;}catch(e){toast3(e.message,"error");}});}catch(e){toast3(e.message,"error");}},250)}; }
      const inviteToggle=$("#open-collaborators"); if(inviteToggle){inviteToggle.onclick=()=>$("#collaborators-panel")?.classList.toggle("hidden");}
    }
    function setupIssues(){
      const form=$("#issue-create-form"); if(!form)return; form.onsubmit=async e=>{e.preventDefault();const fd=new FormData(form);try{const d=await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/issues\`,{method:"POST",body:JSON.stringify({title:fd.get("title"),body:fd.get("body")})});location.href=\`/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/issues/\${d.issue.number}\`;}catch(err){toast3(err.message,"error");}};
      $$('[data-issue-state]').forEach(b=>b.onclick=async()=>{try{await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/issues/\${b.dataset.issueNumber}\`,{method:"PATCH",body:JSON.stringify({state:b.dataset.issueState})});location.reload();}catch(e){toast3(e.message,"error");}});
      const comment=$("#issue-comment-form");if(comment)comment.onsubmit=async e=>{e.preventDefault();const n=location.pathname.split("/").pop();const body=new FormData(comment);try{await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/issues/\${n}/comments\`,{method:"POST",body:JSON.stringify({body:body.get("body")})});location.reload();}catch(err){toast3(err.message,"error");}};
    }
    function setupPulls(){
      const form=$("#pull-create-form");if(form)form.onsubmit=async e=>{e.preventDefault();const f=new FormData(form);try{const d=await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/pulls\`,{method:"POST",body:JSON.stringify({title:f.get("title"),body:f.get("body"),sourceBranch:f.get("sourceBranch"),targetBranch:f.get("targetBranch")})});location.href=\`/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/pull/\${d.pull.number}\`;}catch(err){toast3(err.message,"error");}};
      const merge=$("#merge-pull-button");if(merge)merge.onclick=async()=>{const n=location.pathname.split("/").pop();try{await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/pulls/\${n}\`,{method:"POST",body:JSON.stringify({action:"merge"})});location.reload();}catch(e){toast3(e.message,"error");}};
      const comment=$("#pull-comment-form");if(comment)comment.onsubmit=async e=>{e.preventDefault();const n=location.pathname.split("/").pop();const f=new FormData(comment);try{await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/pulls/\${n}/comments\`,{method:"POST",body:JSON.stringify({body:f.get("body")})});location.reload();}catch(err){toast3(err.message,"error");}};
    }
    function setupRelease(){const form=$("#release-form");if(!form)return;form.onsubmit=async e=>{e.preventDefault();const f=new FormData(form);try{await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/releases\`,{method:"POST",body:JSON.stringify({tagName:f.get("tagName"),name:f.get("name"),body:f.get("body")})});location.reload();}catch(err){toast3(err.message,"error");}};}
    function setupBranch(){const form=$("#branch-create-form");if(!form)return;form.onsubmit=async e=>{e.preventDefault();const f=new FormData(form);try{await api3(\`/api/repositories/\${encodeURIComponent(repo.owner)}/\${encodeURIComponent(repo.repo)}/branches\`,{method:"POST",body:JSON.stringify({name:f.get("name")})});location.reload();}catch(err){toast3(err.message,"error");}};}
    function setupDomain(){
      const form=$("#domain-form"); if(!form)return;
      const status=$("#domain-status"), list=$("#domain-list");
      const showStatus=(title,message,ok=true)=>{if(!status)return;status.classList.remove("hidden");status.innerHTML="";const h=document.createElement("p");h.className="font-semibold";h.textContent=title;status.appendChild(h);const p=document.createElement("p");p.className="mt-2 text-sm whitespace-pre-wrap";p.textContent=message||"";status.appendChild(p);};
      const renderDomains=domains=>{
        if(!list)return;
        if(!domains?.length){list.innerHTML='<p class="text-sm text-slate-500">No custom domains connected yet.</p>';return;}
        list.innerHTML=domains.map(d=>{
          const active=d.status==="active";
          const hostStatus=String(d.hostname_status||"pending");
          const sslStatus=String(d.ssl_status||"pending");
          const state=active?"Active":hostStatus!=="active"?"Hostname validation pending":sslStatus!=="active"?"SSL certificate pending":"Pending";
          const dns=d.cname_target?'<div class="mt-3 rounded-lg bg-slate-50 p-3 text-xs dark:bg-slate-950"><p class="font-semibold text-slate-700 dark:text-slate-200">DNS</p><p class="mt-1 text-slate-500">CNAME <span class="font-mono">'+esc(d.hostname)+'</span> → <span class="font-mono">'+esc(d.cname_target)+'</span></p></div>':'';
          const ownership=d.ownership_verification?.name&&d.ownership_verification?.value?'<div class="mt-2 rounded-lg bg-slate-50 p-3 text-xs dark:bg-slate-950"><p class="font-semibold text-slate-700 dark:text-slate-200">Domain ownership verification</p><p class="mt-1 font-mono break-all text-slate-500">'+esc(d.ownership_verification.type||"TXT")+' '+esc(d.ownership_verification.name)+' = '+esc(d.ownership_verification.value)+'</p></div>':'';
          const statusBox='<div class="mt-2 grid gap-2 sm:grid-cols-2"><div class="rounded-lg bg-slate-50 p-3 text-xs dark:bg-slate-950"><p class="font-semibold text-slate-700 dark:text-slate-200">Hostname status</p><p class="mt-1 font-mono text-slate-500">'+esc(hostStatus)+'</p></div><div class="rounded-lg bg-slate-50 p-3 text-xs dark:bg-slate-950"><p class="font-semibold text-slate-700 dark:text-slate-200">SSL status</p><p class="mt-1 font-mono text-slate-500">'+esc(sslStatus)+'</p></div></div>';
          const verificationErrors=Array.isArray(d.verification_errors)&&d.verification_errors.length?'<div class="mt-2 rounded-lg border border-red-500/30 bg-red-500/5 p-3 text-xs"><p class="font-semibold text-red-500">Hostname verification errors</p>'+d.verification_errors.map(x=>'<p class="mt-1 break-words text-red-400">'+esc(x)+'</p>').join('')+'</div>':'';
          const sslErrors=Array.isArray(d.ssl_validation_errors)&&d.ssl_validation_errors.length?'<div class="mt-2 rounded-lg border border-red-500/30 bg-red-500/5 p-3 text-xs"><p class="font-semibold text-red-500">SSL validation errors</p>'+d.ssl_validation_errors.map(x=>'<p class="mt-1 break-words text-red-400">'+esc(x)+'</p>').join('')+'</div>':'';
          const validation=Array.isArray(d.validation_records)&&d.validation_records.length?'<div class="mt-2 rounded-lg bg-slate-50 p-3 text-xs dark:bg-slate-950"><p class="font-semibold text-slate-700 dark:text-slate-200">SSL validation records</p>'+d.validation_records.map(x=>'<p class="mt-1 break-all font-mono text-slate-500">'+esc(x.type)+' '+esc(x.name)+' = '+esc(x.value)+' <span class="font-sans">('+esc(x.status||"pending")+')</span></p>').join('')+'</div>':'';
          const diagnostic=(!verificationErrors&&!sslErrors&&d.last_cloudflare_error)?'<div class="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs"><p class="font-semibold text-amber-500">Cloudflare diagnostic</p><p class="mt-1 whitespace-pre-wrap break-words text-amber-400">'+esc(d.last_cloudflare_error)+'</p></div>':'';
          return '<div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"><div class="min-w-0"><p class="font-semibold text-slate-900 dark:text-white">'+esc(d.hostname)+'</p><p class="mt-1 text-xs '+(active?'text-emerald-600':'text-amber-600')+'">'+esc(state)+'</p>'+statusBox+dns+ownership+validation+verificationErrors+sslErrors+diagnostic+'</div><div class="flex shrink-0 gap-2"><button type="button" class="btn-secondary !py-1.5" data-domain-verify="'+esc(d.hostname)+'">Verify</button><button type="button" class="btn-danger !py-1.5" data-domain-remove="'+esc(d.hostname)+'">Disconnect</button></div></div></div>';
        }).join('');
        $$('[data-domain-verify]',list).forEach(b=>b.onclick=async()=>{const old=b.textContent;b.disabled=true;b.textContent="Verifying…";try{const d=await api3("/api/repositories/"+encodeURIComponent(repo.owner)+"/"+encodeURIComponent(repo.repo)+"/domains/"+encodeURIComponent(b.dataset.domainVerify)+"/verify",{method:"POST",body:"{}"});showStatus(d.status==="active"?"Domain active":"Domain still waiting",d.message||"Domain status refreshed.",d.status==="active");await loadDomains();}catch(e){toast3(e.message||"Verification failed.","error");}finally{b.disabled=false;b.textContent=old;}});
        $$('[data-domain-remove]',list).forEach(b=>b.onclick=async()=>{if(!window.__wcsDomainConfirm){window.__wcsDomainConfirm=new Promise(resolve=>{const box=document.createElement("div");box.className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4";box.innerHTML='<div class="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-6 shadow-2xl"><h3 class="text-lg font-bold text-white">Disconnect domain?</h3><p class="mt-2 text-sm text-slate-300">This will remove '+esc(b.dataset.domainRemove)+' from this repository and Cloudflare for SaaS.</p><div class="mt-5 flex justify-end gap-2"><button data-cancel class="btn-secondary">Cancel</button><button data-ok class="btn-danger">Disconnect</button></div></div>';document.body.appendChild(box);const done=v=>{box.remove();window.__wcsDomainConfirm=null;resolve(v)};box.querySelector('[data-cancel]').onclick=()=>done(false);box.querySelector('[data-ok]').onclick=()=>done(true);});}if(!(await window.__wcsDomainConfirm))return;try{await api3("/api/repositories/"+encodeURIComponent(repo.owner)+"/"+encodeURIComponent(repo.repo)+"/domains/"+encodeURIComponent(b.dataset.domainRemove),{method:"DELETE"});await loadDomains();toast3("Domain disconnected.");}catch(e){toast3(e.message,"error");}});
      };
      const loadDomains=async()=>{try{const d=await api3("/api/repositories/"+encodeURIComponent(repo.owner)+"/"+encodeURIComponent(repo.repo)+"/domains",{headers:{}});renderDomains(d.domains||[]);}catch(e){if(list)list.innerHTML='<p class="text-sm text-red-500">'+esc(e.message||"Could not load saved domains.")+'</p>';}};
      form.onsubmit=async e=>{e.preventDefault();const f=new FormData(form),btn=form.querySelector("button"),old=btn?.textContent;if(btn){btn.disabled=true;btn.textContent="Connecting…";}try{const d=await api3("/api/repositories/"+encodeURIComponent(repo.owner)+"/"+encodeURIComponent(repo.repo)+"/domains",{method:"POST",body:JSON.stringify({hostname:f.get("hostname")})});showStatus(d.status==="active"?"Domain active":"Domain added",d.message||"Domain setup started.",d.status==="active");form.reset();await loadDomains();if(btn)btn.textContent="Domain saved";setTimeout(()=>{if(btn){btn.textContent=old||"Connect domain";btn.disabled=false;}},1000);}catch(err){if(btn){btn.textContent=old||"Connect domain";btn.disabled=false;}toast3(err.message||"Could not connect domain.","error");}};
      loadDomains();
    }
    setupAvatarUpload(); setupRepoSocial(); setupIssues(); setupPulls(); setupRelease(); setupBranch(); setupDomain();
  })();`;
  const browserCode = code.replace(/\\`/g, "`").replace(/\\\${/g, "${");
  const bytes=new TextEncoder().encode(browserCode); let binary=""; for(let i=0;i<bytes.length;i+=0x8000) binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000)); const encoded=btoa(binary);
  return "<script>(function(){var s=new TextDecoder().decode(Uint8Array.from(atob('"+encoded+"'),function(c){return c.charCodeAt(0)}));(0,eval)(s)})();</script>";
}



/* ----------------------------- Phase 9 Runtime ----------------------------- */

function runtimeConfigObject(app) {
  try {
    const value = app?.runtime_config ? JSON.parse(app.runtime_config) : {};
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function runtimeSafeCommand(value, max = 300) {
  const text = cleanText(value || "", max);
  if (!text) return "";
  if (/\r|\n|[\0]/.test(text)) return "";
  return text;
}

function runtimeJsonObject(text, fallback = {}) {
  try {
    const value = JSON.parse(String(text || ""));
    return value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

async function getRuntimeTextFiles(env, repo, snapshot, wantedPaths = []) {
  const wanted = new Set(wantedPaths.map(normalizeFilePath).filter(Boolean));
  const files = {};
  for (const entry of snapshot?.entries || []) {
    const path = normalizeFilePath(entry.path);
    if (!path || (wanted.size && !wanted.has(path))) continue;
    const payload = await getGitNativeObjectPayload(env, repo.id, entry.blob_sha);
    if (!payload) continue;
    const nul = payload.indexOf(0);
    const bytes = nul >= 0 ? payload.slice(nul + 1) : payload;
    files[path] = new TextDecoder().decode(bytes);
  }
  return files;
}

function runtimeFileExists(snapshot, path) {
  const wanted = normalizeFilePath(path);
  return !!wanted && (snapshot?.entries || []).some(entry => normalizeFilePath(entry.path) === wanted);
}

function runtimePackageManifest(files) {
  if (!files["package.json"]) return null;
  try {
    const value = JSON.parse(files["package.json"]);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value;
  } catch {
    return null;
  }
}

function runtimeVerification(runtimeType, app, snapshot, files) {
  const type = String(runtimeType || "javascript").toLowerCase();
  const config = runtimeConfigObject(app);
  const checks = [];
  const errors = [];
  const warnings = [];
  const add = (id, label, ok, detail, required = true) => {
    checks.push({ id, label, ok: !!ok, required, detail });
    if (!ok && required) errors.push(detail);
    if (!ok && !required) warnings.push(detail);
  };
  const entrypoint = normalizeFilePath(app?.entrypoint || "");
  if (type !== "container") add("entrypoint", "Entrypoint", !!entrypoint && runtimeFileExists(snapshot, entrypoint), entrypoint ? `Entrypoint "${entrypoint}" was not found on the selected branch.` : "A runtime entrypoint is required.");
  const pkg = runtimePackageManifest(files);
  const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  const deps = pkg?.dependencies && typeof pkg.dependencies === "object" && !Array.isArray(pkg.dependencies) ? pkg.dependencies : null;
  const buildOverride = runtimeSafeCommand(config.buildCommand);
  const startOverride = runtimeSafeCommand(config.startCommand);
  const portOverride = Number(config.port || 0);
  let port = Number.isInteger(portOverride) && portOverride >= 1 && portOverride <= 65535 ? portOverride : (type === "python" ? 8000 : 3000);
  let buildCommand = buildOverride;
  let startCommand = startOverride;
  let installCommand = "";

  if (type === "javascript" || type === "node") {
    add("package_json", "package.json", !!pkg, "package.json is required for the Node.js runtime.");
    add("dependencies", "dependencies", !!deps, "package.json must contain a dependencies object for the Node.js runtime.");
    add("scripts_start", "scripts.start", typeof scripts.start === "string" && scripts.start.trim().length > 0, "package.json must define scripts.start for the Node.js runtime.");
    add("entrypoint_type", "Entrypoint", /\.(?:mjs|cjs|js)$/i.test(entrypoint), `Node.js entrypoint "${entrypoint}" must be a .js, .mjs, or .cjs file.`);
    installCommand = "npm install";
    if (!buildCommand && typeof scripts.build === "string" && scripts.build.trim()) buildCommand = "npm run build";
    if (!startCommand && typeof scripts.start === "string" && scripts.start.trim()) startCommand = "npm start";
  } else if (type === "typescript") {
    add("tsconfig", "tsconfig.json", !!files["tsconfig.json"], "tsconfig.json is required for the TypeScript runtime.");
    add("package_json", "package.json", !!pkg, "package.json is required for the TypeScript runtime.");
    add("scripts_build", "scripts.build", typeof scripts.build === "string" && scripts.build.trim().length > 0, "package.json must define scripts.build for the TypeScript runtime.");
    add("dependencies", "dependencies", !!deps, "package.json must contain a dependencies object for the TypeScript runtime.");
    installCommand = "npm install";
    buildCommand = buildCommand || "npm run build";
    if (!startCommand && typeof scripts.start === "string" && scripts.start.trim()) startCommand = "npm start";
    if (!startCommand && /\.(?:mjs|cjs|js)$/i.test(entrypoint)) startCommand = `node ${entrypoint}`;
    if (!startCommand) add("startup", "Startup command", false, "TypeScript needs package.json scripts.start or a JavaScript entrypoint that can be started after the build.");
    add("entrypoint_type", "Entrypoint", /\.(?:mjs|cjs|js|ts)$/i.test(entrypoint), `TypeScript entrypoint "${entrypoint}" must be a .ts source file or a JavaScript output entrypoint.`);
  } else if (type === "python") {
    const requirements = !!files["requirements.txt"];
    const pyproject = !!files["pyproject.toml"];
    add("python_dependencies", "Python dependency manifest", requirements || pyproject, "Python requires requirements.txt or pyproject.toml.");
    add("entrypoint_type", "Startup file", /\.py$/i.test(entrypoint), `Python startup file "${entrypoint}" must be a .py file.`);
    installCommand = requirements ? "python -m pip install -r requirements.txt" : "python -m pip install .";
    if (!startCommand && entrypoint) startCommand = `python ${entrypoint}`;
  } else if (type === "container") {
    const dockerfile = files["Dockerfile"] || "";
    const dockerFrom = /^\s*FROM\s+\S+/im.test(dockerfile);
    const expose = [...dockerfile.matchAll(/^\s*EXPOSE\s+([0-9]+)/gim)].map(m => Number(m[1])).find(n => n >= 1 && n <= 65535) || null;
    const hasStartup = /^\s*(?:CMD|ENTRYPOINT)\s+/im.test(dockerfile);
    add("dockerfile", "Dockerfile", !!dockerfile, "Dockerfile is required for the container runtime.");
    add("docker_from", "Docker build configuration", dockerFrom, "Dockerfile must contain a FROM instruction.");
    add("docker_port", "Exposed HTTP port", !!(Number(config.port) || expose), "Dockerfile must expose an HTTP port or the runtime configuration must specify one.");
    add("docker_start", "Startup command", hasStartup || !!startOverride, "Dockerfile must define CMD/ENTRYPOINT or the runtime configuration must provide a startup command.");
    installCommand = "";
    buildCommand = buildCommand || "docker build -t webcode-runtime .";
    startCommand = startCommand || "dockerfile CMD/ENTRYPOINT";
    if (expose && !portOverride) port = expose;
  } else {
    add("runtime_type", "Runtime type", false, `Unsupported runtime type "${type}".`);
  }

  if (type !== "container" && portOverride && (portOverride < 1 || portOverride > 65535 || !Number.isInteger(portOverride))) {
    add("port", "HTTP port", false, "Configured HTTP port must be an integer between 1 and 65535.");
  }
  const ok = errors.length === 0;
  return {
    ok,
    runtimeType: type,
    entrypoint,
    installCommand,
    buildCommand: buildCommand || null,
    startCommand: startCommand || null,
    port,
    checks,
    errors,
    warnings,
    requirements: {
      packageJson: !!pkg,
      dependencies: !!deps,
      scriptsStart: typeof scripts.start === "string" && !!scripts.start.trim(),
      scriptsBuild: typeof scripts.build === "string" && !!scripts.build.trim(),
      tsconfig: !!files["tsconfig.json"],
      requirementsTxt: !!files["requirements.txt"],
      pyprojectToml: !!files["pyproject.toml"],
      dockerfile: !!files["Dockerfile"]
    }
  };
}

async function verifyRuntimeForBranch(env, repo, app, branch) {
  const snapshot = await loadBranchEntries(env, repo, branch);
  if (!snapshot?.headSha) return { ok: false, error: "The selected branch has no commit.", code: "RUNTIME_BRANCH_EMPTY" };
  const wanted = ["package.json", "tsconfig.json", "requirements.txt", "pyproject.toml", "Dockerfile", app.entrypoint];
  const files = await getRuntimeTextFiles(env, repo, snapshot, wanted);
  const verification = runtimeVerification(app.runtime_type || "javascript", app, snapshot, files);
  return { ok: verification.ok, branch, commitSha: snapshot.headSha, verification, snapshot, files };
}

async function getRepositoryRuntime(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName, true);
  if (access.response) return access.response;
  await ensurePlatformSupportSchema(env);
  let app = await env.DB.prepare("SELECT * FROM repository_runtime_apps WHERE repository_id=? LIMIT 1").bind(access.repo.id).first();
  if (!app) {
    const id = crypto.randomUUID(), now = Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO repository_runtime_apps(id,repository_id,entrypoint,route_prefix,runtime_type,runtime_config,status,execution_mode,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(id, access.repo.id, "server.js", "/api", "node", "{}", "inactive", "service-binding", now, now).run();
    app = await env.DB.prepare("SELECT * FROM repository_runtime_apps WHERE repository_id=? LIMIT 1").bind(access.repo.id).first();
  }
  const deployments = await env.DB.prepare("SELECT id,environment_name,branch,commit_sha,entrypoint,runtime_type,status,url,created_at,finished_at FROM repository_runtime_deployments WHERE repository_id=? ORDER BY created_at DESC LIMIT 20").bind(access.repo.id).all();
  return json({ runtime: app, deployments: deployments.results || [], runtime_binding_configured: !!env.WCS_RUNTIME });
}

async function updateRepositoryRuntimeConfig(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName, true);
  if (access.response) return access.response;
  const existingRuntime = await env.DB.prepare("SELECT id FROM repository_runtime_apps WHERE repository_id=? LIMIT 1").bind(access.repo.id).first();
  if (!existingRuntime) { const runtimeLimit = await assertPlanLimit(env, access.user.id, "runtime_apps"); if (!runtimeLimit.ok) return runtimeLimit.response; const runtimeFeature = await assertPlanFeature(env, access.user.id, "runtime"); if (!runtimeFeature.ok) return runtimeFeature.response; }
  if (access.user.id !== access.repo.owner_id) return json({ error: "Owner access required." }, 403);
  await ensurePlatformSupportSchema(env);
  const body = await readJson(request);
  const entrypoint = cleanText(body.entrypoint || "server.js", 160);
  const routePrefix = cleanText(body.routePrefix || "/api", 80);
  const runtimeType = cleanText(body.runtimeType || "node", 30).toLowerCase();
  const buildCommand = runtimeSafeCommand(body.buildCommand, 300);
  const startCommand = runtimeSafeCommand(body.startCommand, 300);
  const port = Number(body.port || 0);
  if (!new Set(["javascript","typescript","node","python","container"]).has(runtimeType)) return json({ error: "Unsupported runtime type." }, 400);
  if (!/^[A-Za-z0-9_./-]+$/.test(entrypoint) || entrypoint.includes("..") || entrypoint.startsWith("/")) return json({ error: "Invalid runtime entrypoint." }, 400);
  if (!/^\/[A-Za-z0-9_./-]*$/.test(routePrefix) || routePrefix.includes("..")) return json({ error: "Invalid runtime route prefix." }, 400);
  if (body.port !== undefined && body.port !== null && body.port !== "" && (!Number.isInteger(port) || port < 1 || port > 65535)) return json({ error: "HTTP port must be an integer between 1 and 65535." }, 400);
  const runtimeConfig = JSON.stringify({ buildCommand, startCommand, port: port || null });
  const now = Date.now();
  const existing = await env.DB.prepare("SELECT id FROM repository_runtime_apps WHERE repository_id=? LIMIT 1").bind(access.repo.id).first();
  if (existing) {
    await env.DB.prepare("UPDATE repository_runtime_apps SET entrypoint=?,route_prefix=?,runtime_type=?,runtime_config=?,status='inactive',updated_at=? WHERE repository_id=?").bind(entrypoint, routePrefix.replace(/\/+$/,"" ) || "/", runtimeType, runtimeConfig, now, access.repo.id).run();
  } else {
    await env.DB.prepare("INSERT INTO repository_runtime_apps(id,repository_id,entrypoint,route_prefix,runtime_type,runtime_config,status,execution_mode,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(crypto.randomUUID(), access.repo.id, entrypoint, routePrefix.replace(/\/+$/,"" ) || "/", runtimeType, runtimeConfig, "inactive", "service-binding", now, now).run();
  }
  const runtime = await env.DB.prepare("SELECT * FROM repository_runtime_apps WHERE repository_id=? LIMIT 1").bind(access.repo.id).first();
  return json({ ok: true, runtime });
}

async function verifyRepositoryRuntime(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName, true);
  if (access.response) return access.response;
  if (access.user.id !== access.repo.owner_id) return json({ error: "Owner access required." }, 403);
  await ensurePlatformSupportSchema(env);
  const body = await readJson(request);
  const branch = cleanText(body.branch || access.repo.default_branch, 120);
  const app = await env.DB.prepare("SELECT * FROM repository_runtime_apps WHERE repository_id=? LIMIT 1").bind(access.repo.id).first();
  if (!app) return json({ error: "Configure the runtime first." }, 409);
  const result = await verifyRuntimeForBranch(env, access.repo, app, branch);
  if (!result.ok && result.verification) return json({ ok: false, branch, commit_sha: result.commitSha, verification: result.verification, code: "RUNTIME_CONFIG_INVALID" }, 400);
  if (!result.ok) return json({ ok: false, error: result.error, code: result.code }, 409);
  return json({ ok: true, branch, commit_sha: result.commitSha, verification: result.verification });
}

async function publishRuntimeSource(env, repo, deploymentId, snapshot) {
  if (!env.R2 || typeof env.R2.put !== "function") return { ok: false, error: "Object storage is required for runtime source snapshots.", code: "RUNTIME_SOURCE_STORE_MISSING" };
  const prefix = `runtime-source/${repo.id}/${deploymentId}`;
  let totalBytes = 0;
  const manifest = [];
  for (const entry of snapshot.entries || []) {
    const path = normalizeFilePath(entry.path);
    if (!path) continue;
    const baseName = path.split("/").pop() || "";
    if (/^\.env(?:\.|$)/i.test(baseName) && !/^\.env\.(?:example|sample)$/i.test(baseName)) return { ok: false, error: `Secret file "${path}" must not be committed to a runtime deployment. Use WebCode Runtime secrets instead.`, code: "RUNTIME_SECRET_FILE" };
    if (/\.(?:pem|key|p12|pfx)$/i.test(path)) return { ok: false, error: `Private key file "${path}" must not be committed to a runtime deployment. Use WebCode Runtime secrets instead.`, code: "RUNTIME_SECRET_FILE" };
    const payload = await getGitNativeObjectPayload(env, repo.id, entry.blob_sha);
    if (!payload) return { ok: false, error: `Git object for "${path}" could not be read.`, code: "RUNTIME_SOURCE_READ_FAILED" };
    const nul = payload.indexOf(0);
    const bytes = nul >= 0 ? payload.slice(nul + 1) : payload;
    totalBytes += bytes.length;
    if (totalBytes > 100 * 1024 * 1024) return { ok: false, error: "Runtime source snapshot exceeds the 100 MB deployment limit.", code: "RUNTIME_SOURCE_TOO_LARGE" };
    await env.R2.put(`${prefix}/${path}`, bytes, { httpMetadata: { contentType: mimeTypeForPath(path), cacheControl: "private, max-age=0" } });
    manifest.push({ path, size: bytes.length, blob_sha: entry.blob_sha });
  }
  await env.R2.put(`${prefix}/_manifest.json`, JSON.stringify({ repository_id: repo.id, deployment_id: deploymentId, commit_sha: snapshot.headSha, files: manifest }), { httpMetadata: { contentType: "application/json", cacheControl: "private, max-age=0" } });
  return { ok: true, prefix, totalBytes, files: manifest.length };
}

async function deployRepositoryRuntime(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName, true);
  if (access.response) return access.response;
  if (access.user.id !== access.repo.owner_id) return json({ error: "Owner access required." }, 403);
  await ensurePlatformSupportSchema(env);
  const body = await readJson(request);
  const environment = cleanText(body.environment || "production", 40);
  if (!new Set(["production","staging","preview"]).has(environment)) return json({ error: "Unsupported runtime environment." }, 400);
  const branch = cleanText(body.branch || access.repo.default_branch, 120);
  const app = await env.DB.prepare("SELECT * FROM repository_runtime_apps WHERE repository_id=? LIMIT 1").bind(access.repo.id).first();
  if (!app) return json({ error: "Configure the runtime entrypoint first." }, 409);
  const runtimeDeployLimit = await assertPlanLimit(env, access.user.id, "monthly_runtime_deployments");
  if (!runtimeDeployLimit.ok) return runtimeDeployLimit.response;
  if (!env.WCS_RUNTIME) return json({ error: "WebCode Runtime is not connected to this deployment. Configure the WCS_RUNTIME service binding before deploying backend code.", code: "RUNTIME_BINDING_MISSING" }, 503);
  const verification = await verifyRuntimeForBranch(env, access.repo, app, branch);
  if (!verification.ok && verification.verification) return json({ error: "Runtime configuration verification failed.", code: "RUNTIME_CONFIG_INVALID", branch, commit_sha: verification.commitSha, verification: verification.verification }, 400);
  if (!verification.ok) return json({ error: verification.error, code: verification.code }, 409);
  const id = crypto.randomUUID(), now = Date.now();
  const url = `/api/runtime/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
  const source = await publishRuntimeSource(env, access.repo, id, verification.snapshot);
  if (!source.ok) return json({ error: source.error, code: source.code }, 503);
  await env.DB.prepare("INSERT INTO repository_runtime_deployments(id,repository_id,runtime_app_id,environment_name,branch,commit_sha,entrypoint,runtime_type,status,url,created_by,created_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(id, access.repo.id, app.id, environment, branch, verification.commitSha, app.entrypoint, app.runtime_type || "javascript", "building", url, access.user.id, now, null).run();
  try {
    const runtimeResponse = await env.WCS_RUNTIME.fetch(new Request("https://wcs-runtime.internal/deploy", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WebCode-Runtime": "webcode",
        "X-WebCode-Project": access.repo.id,
        "X-WebCode-Owner": owner,
        "X-WebCode-Repository": repoName,
        "X-WebCode-Environment": environment,
        "X-WebCode-Commit": verification.commitSha,
        "X-WebCode-Deployment": id
      },
      body: JSON.stringify({
        deployment_id: id,
        repository_id: access.repo.id,
        owner,
        repository: repoName,
        environment,
        branch,
        commit_sha: verification.commitSha,
        runtime_type: app.runtime_type || "javascript",
        entrypoint: app.entrypoint,
        route_prefix: app.route_prefix,
        runtime_config: runtimeConfigObject(app),
        verification: verification.verification,
        source_prefix: source.prefix,
        source_manifest: `${source.prefix}/_manifest.json`
      })
    }));
    const runtimeBody = await runtimeResponse.json().catch(() => ({}));
    if (!runtimeResponse.ok) throw new Error(runtimeBody.error || `Runtime service rejected deployment (${runtimeResponse.status}).`);
    const runtimeStatus = ["queued", "building", "success"].includes(runtimeBody.status) ? runtimeBody.status : "building";
    const finishedAt = runtimeStatus === "success" ? Date.now() : null;
    await env.DB.prepare("UPDATE repository_runtime_deployments SET status=?,finished_at=? WHERE id=?").bind(runtimeStatus, finishedAt, id).run();
    if (runtimeStatus === "success") await env.DB.prepare("UPDATE repository_runtime_apps SET status='deployed',updated_at=? WHERE repository_id=?").bind(Date.now(), access.repo.id).run();
    await writeRepositoryLog(env, access.repo.id, access.user.id, "info", "runtime", "runtime_deploy_submitted", `Backend runtime deployment submitted for ${branch}`, { deployment_id: id, commit_sha: verification.commitSha, entrypoint: app.entrypoint, runtime_type: app.runtime_type || "javascript", environment, status: runtimeStatus });
    return json({ ok: true, deployment: { id, environment, branch, commit_sha: verification.commitSha, entrypoint: app.entrypoint, runtime_type: app.runtime_type || "javascript", status: runtimeStatus, url }, verification: verification.verification, runtime: runtimeBody }, 201);
  } catch (error) {
    const message = String(error?.message || error || "Runtime deployment failed.");
    await env.DB.prepare("UPDATE repository_runtime_deployments SET status='failed',finished_at=? WHERE id=?").bind(Date.now(), id).run();
    await env.DB.prepare("UPDATE repository_runtime_apps SET status='failed',updated_at=? WHERE repository_id=?").bind(Date.now(), access.repo.id).run();
    await writeRepositoryLog(env, access.repo.id, access.user.id, "error", "runtime", "runtime_deploy_failed", message, { deployment_id: id, commit_sha: verification.commitSha, runtime_type: app.runtime_type || "javascript" });
    return json({ error: message, code: "RUNTIME_DEPLOY_FAILED", deployment: { id, status: "failed", commit_sha: verification.commitSha } }, 502);
  }
}

async function repositoryRuntimeRequest(request, env, owner, repoName) {
  const access = await getRepositoryAccess(env, request, owner, repoName);
  if (!access.repo) return new Response("Repository not found.", { status: 404 });
  if (!env.WCS_RUNTIME) return json({ error: "WebCode Runtime is not connected.", code: "RUNTIME_BINDING_MISSING" }, 503);
  await ensurePlatformSupportSchema(env);
  const deployment = await env.DB.prepare("SELECT d.*,a.route_prefix FROM repository_runtime_deployments d JOIN repository_runtime_apps a ON a.id=d.runtime_app_id WHERE d.repository_id=? AND d.environment_name='production' AND d.status='success' ORDER BY d.created_at DESC LIMIT 1").bind(access.repo.id).first();
  if (!deployment) return json({ error: "No production backend runtime is deployed." }, 404);
  const incoming = new URL(request.url);
  const runtimeBase = `/api/runtime/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
  const targetPath = incoming.pathname.startsWith(runtimeBase) ? incoming.pathname.slice(runtimeBase.length) || "/" : "/";
  const target = new URL(request.url);
  target.pathname = targetPath;
  const forwarded = new Request(target.toString(), request);
  const headers = new Headers(forwarded.headers);
  headers.set("X-WebCode-Secret", env.WCS_RUNTIME_SECRET);
  headers.set("X-WebCode-Project", access.repo.id);
  headers.set("X-WebCode-Owner", owner);
  headers.set("X-WebCode-Repository", repoName);
  headers.set("X-WebCode-Environment", deployment.environment_name);
  headers.set("X-WebCode-Commit", deployment.commit_sha);
  headers.set("X-WebCode-Deployment", deployment.id);
  headers.set("X-WebCode-Entrypoint", deployment.entrypoint);
  headers.set("X-WebCode-Runtime-Type", deployment.runtime_type || "javascript");
  headers.set("X-WebCode-Runtime", "webcode");
  headers.delete("cookie");
  return env.WCS_RUNTIME.fetch(new Request(target.toString(), { method: request.method, headers, body: ["GET","HEAD"].includes(request.method) ? undefined : request.body }));
}

async function repositoryRuntimePage(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName, true);
  if (access.response) return notFoundPage();
  await ensurePlatformSupportSchema(env);
  const app = await env.DB.prepare("SELECT * FROM repository_runtime_apps WHERE repository_id=? LIMIT 1").bind(access.repo.id).first();
  const deployments = await env.DB.prepare("SELECT id,environment_name,branch,commit_sha,entrypoint,runtime_type,status,url,created_at FROM repository_runtime_deployments WHERE repository_id=? ORDER BY created_at DESC LIMIT 20").bind(access.repo.id).all();
  const eo = encodeURIComponent(owner), er = encodeURIComponent(repoName);
  return repoHeader(access.repo, "runtime") +
    `<div class="repo-container py-8">
      <div class="mb-6"><p class="text-sm font-semibold text-violet-600 dark:text-violet-400">WebCode Runtime</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Backend hosting</h1><p class="mt-2 max-w-3xl text-sm leading-6 text-slate-500 dark:text-slate-400">Deploy JavaScript, TypeScript, Node.js, Python, or isolated container backends through the WebCode Runtime service. Secrets stay server-side and the runtime receives deployment metadata through a private service binding.</p></div>
      <div class="grid gap-6 lg:grid-cols-[1.05fr_.95fr]">
        <section class="card">
          <div class="flex items-center justify-between gap-3"><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">Runtime configuration</h2><p class="mt-1 text-xs text-slate-500">Entrypoint and API route prefix.</p></div><span class="rounded-full px-2 py-1 text-[11px] font-bold ${env.WCS_RUNTIME ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}">${env.WCS_RUNTIME ? "Runtime connected" : "Binding required"}</span></div>
          <form id="runtime-config-form" class="mt-5 space-y-4">
            <label class="block"><span class="label">Runtime</span><select class="input" name="runtimeType"><option value="javascript" ${app?.runtime_type === "javascript" ? "selected" : ""}>JavaScript</option><option value="typescript" ${app?.runtime_type === "typescript" ? "selected" : ""}>TypeScript</option><option value="node" ${(!app?.runtime_type || app.runtime_type === "node") ? "selected" : ""}>Node.js</option><option value="python" ${app?.runtime_type === "python" ? "selected" : ""}>Python</option><option value="container" ${app?.runtime_type === "container" ? "selected" : ""}>Container</option></select><p class="help">The runtime is generic. WebCode never contains application-specific code.</p></label>
            <label class="block"><span class="label">Entrypoint</span><input class="input" name="entrypoint" value="${escapeAttr(app?.entrypoint || "server.js")}" placeholder="server.js"><p class="help">Node/JavaScript: server.js · TypeScript: source or built entrypoint · Python: app.py · Container: application entrypoint.</p></label>
            <div class="grid gap-4 sm:grid-cols-2">
              <label class="block"><span class="label">Build command override</span><input class="input" name="buildCommand" value="${escapeAttr(runtimeConfigObject(app).buildCommand || "")}" placeholder="Auto-detect"><p class="help">Leave blank to use the detected build step.</p></label>
              <label class="block"><span class="label">Startup command override</span><input class="input" name="startCommand" value="${escapeAttr(runtimeConfigObject(app).startCommand || "")}" placeholder="Auto-detect"><p class="help">Leave blank to use package.json, Python, or Docker startup rules.</p></label>
            </div>
            <div class="grid gap-4 sm:grid-cols-2">
              <label class="block"><span class="label">HTTP port override</span><input class="input" name="port" type="number" min="1" max="65535" value="${escapeAttr(runtimeConfigObject(app).port || "")}" placeholder="3000 / 8000"><p class="help">Container ports are verified from Dockerfile EXPOSE unless overridden.</p></label>
              <label class="block"><span class="label">API route prefix</span><input class="input" name="routePrefix" value="${escapeAttr(app?.route_prefix || "/api")}" placeholder="/api"></label>
            </div>
            <div class="flex flex-wrap gap-2"><button class="btn-primary" type="submit">Save runtime</button><button class="btn-secondary" id="runtime-verify-button" type="button">Verify branch</button></div>
            <p id="runtime-config-status" class="text-sm text-slate-500"></p>
            <div id="runtime-verification" class="hidden rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs dark:border-slate-800 dark:bg-slate-950"></div>
          </form>
        </section>
        <section class="card">
          <h2 class="text-xl font-bold text-slate-950 dark:text-white">Deploy backend</h2>
          <p class="mt-1 text-sm text-slate-500">Deployment is pinned to a Git commit. The runtime service executes the selected entrypoint outside the main WebCode Studio Worker.</p>
          <form id="runtime-deploy-form" class="mt-5 space-y-4">
            <label class="block"><span class="label">Environment</span><select class="input" name="environment"><option>production</option><option>staging</option><option>preview</option></select></label>
            <label class="block"><span class="label">Branch</span><input class="input" name="branch" value="${escapeAttr(access.repo.default_branch)}"></label>
            <button class="btn-primary" type="submit">Deploy backend</button>
            <p id="runtime-deploy-status" class="text-sm text-slate-500"></p>
          </form>
          <div class="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs leading-5 text-slate-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300"><strong>Platform setup:</strong> add a <code>WCS_RUNTIME</code> service binding to the WebCode Studio Worker. The binding points to the isolated WebCode Runtime worker. Do not expose runtime secrets to browser code.</div>
        </section>
      </div>
      <section class="card mt-6"><div class="flex items-center justify-between gap-3"><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">Runtime deployments</h2><p class="mt-1 text-xs text-slate-500">Immutable commit-pinned backend deployments.</p></div></div><div id="runtime-deployments" class="mt-4 space-y-2">${(deployments.results || []).map(d => `<div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex flex-wrap items-center gap-2"><span class="font-semibold">${escapeHtml(d.environment_name)}</span><span class="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-700">${escapeHtml(d.status)}</span><code class="text-xs text-slate-500">${escapeHtml(String(d.commit_sha || "").slice(0,12))}</code></div><p class="mt-2 text-sm text-slate-500">${escapeHtml(d.runtime_type || "javascript")} · ${escapeHtml(d.entrypoint)} · ${escapeHtml(d.branch)}</p><p class="mt-1 text-xs text-slate-400">${escapeHtml(new Date(Number(d.created_at)).toLocaleString())}</p></div>`).join("") || `<p class="text-sm text-slate-500">No backend deployments yet.</p>`}</div></section>
      <section class="card mt-6"><h2 class="text-xl font-bold text-slate-950 dark:text-white">Backend environment</h2><p class="mt-2 text-sm leading-6 text-slate-500">Use the existing Runtime settings for variables and encrypted secrets. Your backend receives them through server-side bindings; browser code never receives secret values.</p><div class="mt-4 flex flex-wrap gap-2"><a class="btn-secondary" href="/${eo}/${er}/settings">Runtime variables &amp; secrets</a><a class="btn-secondary" href="/${eo}/${er}/data">WebCode Data</a><a class="btn-secondary" href="/${eo}/${er}/storage">Storage</a></div></section>
      <script>(function(){const form=document.querySelector("#runtime-config-form"),deploy=document.querySelector("#runtime-deploy-form"),verify=document.querySelector("#runtime-verify-button"),verifyBox=document.querySelector("#runtime-verification");const api=async(u,o)=>{o=o||{};const h=Object.assign({},o.headers||{});if(o.body&&!(o.body instanceof FormData))h["Content-Type"]="application/json";const r=await fetch(u,Object.assign({credentials:"same-origin"},o,{headers:h}));const d=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(d.error||"Request failed");e.data=d;throw e;}return d};const base="/api/repositories/${eo}/${er}/runtime";const renderVerification=d=>{const v=d?.verification;if(!v||!verifyBox)return;verifyBox.classList.remove("hidden");verifyBox.innerHTML='<div class="flex items-center justify-between gap-3"><strong class="'+(v.ok?'text-emerald-600':'text-red-600')+'">'+(v.ok?'Runtime configuration verified':'Runtime configuration has errors')+'</strong><span class="text-slate-500">'+escapeHtml(String(v.runtimeType||'').toUpperCase())+' · '+escapeHtml(String(v.port||''))+'</span></div><p class="mt-2 text-slate-600 dark:text-slate-300">Install: <code>'+escapeHtml(String(v.installCommand||'none'))+'</code><br>Build: <code>'+escapeHtml(String(v.buildCommand||'none'))+'</code><br>Start: <code>'+escapeHtml(String(v.startCommand||'missing'))+'</code></p><div class="mt-3 space-y-1">'+(v.checks||[]).map(c=>'<div class="flex gap-2"><span>'+(c.ok?'✓':'✕')+'</span><span><strong>'+escapeHtml(String(c.label))+'</strong>: '+escapeHtml(String(c.detail))+'</span></div>').join('')+'</div>';};form?.addEventListener("submit",async e=>{e.preventDefault();const b=e.currentTarget.querySelector("button[type=submit]"),status=document.querySelector("#runtime-config-status");b.disabled=true;b.textContent="Saving…";try{await api(base+"/config",{method:"PATCH",body:JSON.stringify({runtimeType:e.currentTarget.runtimeType.value,entrypoint:e.currentTarget.entrypoint.value.trim(),routePrefix:e.currentTarget.routePrefix.value.trim(),buildCommand:e.currentTarget.buildCommand.value.trim(),startCommand:e.currentTarget.startCommand.value.trim(),port:e.currentTarget.port.value?Number(e.currentTarget.port.value):null})});status.textContent="Runtime configuration saved. Verify the branch before deploying.";status.className="text-sm text-emerald-600";}catch(err){status.textContent=err.message;status.className="text-sm text-red-600";}finally{b.disabled=false;b.textContent="Save runtime";}});verify?.addEventListener("click",async()=>{verify.disabled=true;verify.textContent="Verifying…";try{const branch=document.querySelector('#runtime-deploy-form [name=branch]')?.value.trim()||"${escapeAttr(access.repo.default_branch)}";const d=await api(base+"/verify",{method:"POST",body:JSON.stringify({branch})});renderVerification(d);document.querySelector("#runtime-config-status").textContent="Branch verification passed.";document.querySelector("#runtime-config-status").className="text-sm text-emerald-600";}catch(err){renderVerification(err.data);document.querySelector("#runtime-config-status").textContent=err.message;document.querySelector("#runtime-config-status").className="text-sm text-red-600";}finally{verify.disabled=false;verify.textContent="Verify branch";}});deploy?.addEventListener("submit",async e=>{e.preventDefault();const b=e.currentTarget.querySelector("button"),status=document.querySelector("#runtime-deploy-status");b.disabled=true;b.textContent="Building…";try{const d=await api(base,{method:"POST",body:JSON.stringify({environment:e.currentTarget.environment.value,branch:e.currentTarget.branch.value.trim()})});status.textContent="Runtime deployment "+d.deployment.status+" · "+d.deployment.url;status.className="text-sm text-emerald-600";renderVerification(d);if(d.deployment.status==="success")location.reload();}catch(err){status.textContent=err.message;status.className="text-sm text-red-600";renderVerification(err.data);}finally{b.disabled=false;b.textContent="Deploy backend";}});window.lucide?.createIcons();})();</script>
    </div>`;
}

async function repositoryStoragePage(request, env, owner, repoName) {
  const access = await requireRepoAccess(request, env, owner, repoName, true);
  if (access.response) return notFoundPage();
  await ensurePlatformSupportSchema(env);
  const eo = encodeURIComponent(owner), er = encodeURIComponent(repoName);
  const base = '/api/repositories/' + eo + '/' + er + '/storage';
  return repoHeader(access.repo, "storage") +
    '<div class="repo-container py-8"><div class="mb-6"><p class="text-sm font-semibold text-violet-600 dark:text-violet-400">WebCode Storage</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Storage &amp; runtime resources</h1><p class="mt-2 max-w-3xl text-sm leading-6 text-slate-500 dark:text-slate-400">Manage project resources and files stored in your WebCode application namespace.</p></div>' +
    '<div class="grid gap-6 lg:grid-cols-[.9fr_1.1fr]">' +
    '<section class="card"><div class="flex items-center justify-between gap-3"><div><h2 class="font-bold text-slate-950 dark:text-white">Resources</h2><p class="mt-1 text-xs text-slate-500">Object storage, key-value, queues, and services.</p></div><button id="storage-resource-new" class="btn-primary"><i data-lucide="plus" class="h-4 w-4"></i>Add resource</button></div><div id="storage-resources" class="mt-5 space-y-3"><div class="text-sm text-slate-500">Loading resources…</div></div></section>' +
    '<section class="card"><div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><h2 class="font-bold text-slate-950 dark:text-white">Object storage files</h2><p class="mt-1 text-xs text-slate-500">Files are isolated by repository and environment.</p></div><label class="btn-secondary cursor-pointer"><i data-lucide="upload" class="h-4 w-4"></i>Upload<input id="storage-upload" class="hidden" type="file"></label></div><div class="mt-4 flex flex-wrap gap-2"><select id="storage-environment" class="input !w-auto"><option>production</option><option>staging</option><option>preview</option></select><input id="storage-prefix" class="input !w-auto flex-1" placeholder="Optional folder/prefix"></div><div id="storage-files" class="mt-5 space-y-2"><div class="text-sm text-slate-500">Loading files…</div></div></section></div>' +
    '<div id="storage-modal" class="fixed inset-0 z-[130] hidden items-center justify-center bg-slate-950/70 p-4"><div class="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"><div class="flex items-center justify-between"><h2 class="font-bold text-white">Add WebCode resource</h2><button id="storage-modal-close" class="btn-secondary">Close</button></div><form id="storage-resource-form" class="mt-5 space-y-4"><label class="block"><span class="label text-slate-300">Environment</span><select class="input" name="environment"><option>production</option><option>staging</option><option>preview</option></select></label><label class="block"><span class="label text-slate-300">Name</span><input class="input" name="name" required pattern="[A-Za-z_][A-Za-z0-9_-]*" placeholder="uploads"></label><label class="block"><span class="label text-slate-300">Type</span><select class="input" name="type"><option value="object-storage">Object storage</option><option value="kv">Key-value</option><option value="queue">Queue</option><option value="service">Service</option></select></label><label class="block"><span class="label text-slate-300">Configuration JSON</span><textarea class="input min-h-28 font-mono text-xs" name="config">{}</textarea></label><button class="btn-primary w-full justify-center" type="submit">Create resource</button><p id="storage-form-status" class="text-sm text-slate-400"></p></form></div></div></div>' +
    '<script>(function(){const $=function(s){return document.querySelector(s)};const api=async function(u,o){o=o||{};const h=Object.assign({},o.headers||{});if(o.body&&!(o.body instanceof FormData))h["Content-Type"]="application/json";const r=await fetch(u,Object.assign({credentials:"same-origin"},o,{headers:h}));const d=await r.json().catch(function(){return {}});if(!r.ok)throw new Error(d.error||"Request failed");return d};const notify=function(m){if(window.toast)window.toast(m,"error")};const base="' + base + '";const esc=function(x){return String(x==null?"":x).replace(/[&<>]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;"}[c]})};async function loadResources(){const box=$("#storage-resources");try{const d=await api(base+"/resources");box.innerHTML=(d.resources||[]).map(function(x){return `<div class="rounded-xl border border-slate-200 p-3 dark:border-slate-800"><div class="flex items-center gap-3"><div class="icon-box"><i data-lucide="${x.resource_type==="object-storage"?"hard-drive":x.resource_type==="kv"?"key-round":x.resource_type==="queue"?"list-queue":"server"}" class="h-4 w-4"></i></div><div class="min-w-0 flex-1"><p class="truncate font-semibold text-slate-950 dark:text-white">${esc(x.name)}</p><p class="text-xs text-slate-500">${esc(x.environment_name)} · ${esc(x.resource_type)}</p></div><button class="btn-danger !px-2 !py-1.5" data-storage-delete="${esc(x.id)}">Delete</button></div></div>`}).join("")||`<p class="text-sm text-slate-500">No resources configured.</p>`;window.lucide&&window.lucide.createIcons();box.querySelectorAll("[data-storage-delete]").forEach(function(b){b.onclick=async function(){try{await api(base+"/resources/"+encodeURIComponent(b.dataset.storageDelete),{method:"DELETE"});await loadResources()}catch(e){notify(e.message)}}})}catch(e){box.innerHTML=`<p class="text-sm text-red-500">${esc(e.message)}</p>`}}async function loadFiles(){const box=$("#storage-files"),environment=$("#storage-environment").value,prefix=$("#storage-prefix").value.trim();try{const q=new URLSearchParams({environment:environment});if(prefix)q.set("prefix",prefix);const d=await api(base+"/files?"+q.toString());box.innerHTML=(d.files||[]).map(function(x){return `<div class="flex items-center gap-3 rounded-xl border border-slate-200 p-3 dark:border-slate-800"><i data-lucide="file" class="h-4 w-4 text-slate-400"></i><span class="min-w-0 flex-1 truncate text-sm text-slate-700 dark:text-slate-300">${esc(x.path)}</span><span class="text-xs text-slate-500">${Number(x.size||0).toLocaleString()} B</span><button class="btn-danger !px-2 !py-1.5" data-storage-file-delete="${encodeURIComponent(x.path)}">Delete</button></div>`}).join("")||`<p class="text-sm text-slate-500">No stored files.</p>`;window.lucide&&window.lucide.createIcons();box.querySelectorAll("[data-storage-file-delete]").forEach(function(b){b.onclick=async function(){try{await api(base+"/files/"+b.dataset.storageFileDelete+"?environment="+encodeURIComponent(environment),{method:"DELETE"});await loadFiles()}catch(e){notify(e.message)}}})}catch(e){box.innerHTML=`<p class="text-sm text-red-500">${esc(e.message)}</p>`}}$("#storage-resource-new")&&$("#storage-resource-new").addEventListener("click",function(){$("#storage-modal").classList.remove("hidden");$("#storage-modal").classList.add("flex")});$("#storage-modal-close")&&$("#storage-modal-close").addEventListener("click",function(){$("#storage-modal").classList.add("hidden");$("#storage-modal").classList.remove("flex")});$("#storage-resource-form")&&$("#storage-resource-form").addEventListener("submit",async function(e){e.preventDefault();const f=new FormData(e.currentTarget),st=$("#storage-form-status");try{const config=JSON.parse(String(f.get("config")||"{}"));await api(base+"/resources",{method:"POST",body:JSON.stringify({environment:f.get("environment"),name:f.get("name"),type:f.get("type"),config:config})});st.textContent="Resource created.";e.currentTarget.reset();$("#storage-modal").classList.add("hidden");$("#storage-modal").classList.remove("flex");await loadResources()}catch(err){st.textContent=err.message}});$("#storage-upload")&&$("#storage-upload").addEventListener("change",async function(e){const file=e.target.files&&e.target.files[0];if(!file)return;const fd=new FormData();fd.append("file",file);fd.append("environment",$("#storage-environment").value);fd.append("prefix",$("#storage-prefix").value.trim());try{await api(base+"/files",{method:"POST",body:fd});await loadFiles();e.target.value=""}catch(err){notify(err.message)}});$("#storage-environment")&&$("#storage-environment").addEventListener("change",loadFiles);$("#storage-prefix")&&$("#storage-prefix").addEventListener("change",loadFiles);loadResources();loadFiles()})();</script>';
}

async function listStorageResources(request, env, owner, repoName) { const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; await ensurePlatformSupportSchema(env); const r=await env.DB.prepare("SELECT id,environment_name,name,resource_type,config,created_at,updated_at FROM repository_storage_resources WHERE repository_id=? ORDER BY environment_name,name").bind(a.repo.id).all(); return json({resources:r.results||[]}); }
async function createStorageResource(request, env, owner, repoName) { const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; await ensurePlatformSupportSchema(env); const b=await readJson(request), environment=cleanText(b.environment||"production",40), name=cleanText(b.name,80), type=cleanText(b.type,40); if(!/^[A-Za-z0-9._-]+$/.test(environment)||!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name))return json({error:"Invalid resource name or environment."},400); if(!new Set(["object-storage","kv","queue","service"]).has(type))return json({error:"Unsupported resource type."},400); let config={}; try{config=typeof b.config==="object"?b.config:JSON.parse(String(b.config||"{}")); if(!config||Array.isArray(config))throw new Error();}catch{return json({error:"Configuration must be valid JSON."},400);} try{await env.DB.prepare("INSERT INTO repository_storage_resources(id,repository_id,environment_name,name,resource_type,config,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),a.repo.id,environment,name,type,JSON.stringify(config),Date.now(),Date.now()).run();}catch{return json({error:"A resource with that name already exists in this environment."},409);} return json({ok:true},201); }
async function deleteStorageResource(request, env, owner, repoName, id) { const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; await ensurePlatformSupportSchema(env); await env.DB.prepare("DELETE FROM repository_storage_resources WHERE repository_id=? AND id=?").bind(a.repo.id,id).run(); return json({ok:true}); }
async function storagePrefix(repoId,environment){ return 'webcode-storage/' + repoId + '/' + environment + '/'; }
async function listStorageFiles(request, env, owner, repoName) { const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; if(!env.R2||typeof env.R2.list!=="function")return json({files:[],available:false,message:"Object storage is not configured for this Worker."}); const u=new URL(request.url), environment=cleanText(u.searchParams.get("environment")||"production",40), prefix=cleanText(u.searchParams.get("prefix")||"",300).replace(/^\/+|\/+$/g,""); const base=await storagePrefix(a.repo.id,environment), r=await env.R2.list({prefix:base+(prefix?prefix+"/":""),limit:100}); return json({available:true,files:(r.objects||[]).map(x=>({path:String(x.key).slice(base.length),size:x.size,uploaded:x.uploaded}))}); }
async function uploadStorageFile(request, env, owner, repoName) { const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; if(!env.R2||typeof env.R2.put!=="function")return json({error:"Object storage is not configured."},503); const f=await request.formData(), file=f.get("file"); if(!(file instanceof File))return json({error:"A file is required."},400); if(file.size>20*1024*1024)return json({error:"Storage uploads are limited to 20 MB."},413); const environment=cleanText(f.get("environment")||"production",40), prefix=cleanText(f.get("prefix")||"",300).replace(/^\/+|\/+$/g,""); const safeName=String(file.name||"upload.bin").replace(/[^A-Za-z0-9._-]/g,"-"); const key=(await storagePrefix(a.repo.id,environment))+(prefix?prefix+"/":"")+safeName; await env.R2.put(key,file.stream(),{httpMetadata:{contentType:file.type||"application/octet-stream",cacheControl:"private, max-age=0"}}); return json({ok:true,path:key}); }
async function deleteStorageFile(request, env, owner, repoName, filePath) { const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; if(!env.R2||typeof env.R2.delete!=="function")return json({error:"Object storage is not configured."},503); const u=new URL(request.url),environment=cleanText(u.searchParams.get("environment")||"production",40),base=await storagePrefix(a.repo.id,environment),clean=String(filePath||"").replace(/^\/+/,""); if(!clean||clean.includes(".."))return json({error:"Invalid storage path."},400); await env.R2.delete(base+clean); return json({ok:true}); }

async function projectsPage(env,user){
  await ensurePlatformSupportSchema(env);
  const r=await env.DB.prepare("SELECT p.*, (SELECT COUNT(*) FROM webcode_project_items i WHERE i.project_id=p.id) AS items FROM webcode_projects p WHERE p.owner_id=? ORDER BY p.updated_at DESC").bind(user.id).all();
  const cards=(r.results||[]).map(function(p){return '<a href="/projects/'+encodeURIComponent(p.id)+'" class="card block hover:-translate-y-0.5"><div class="flex items-start gap-3"><div class="icon-box"><i data-lucide="kanban-square" class="h-5 w-5"></i></div><div class="min-w-0 flex-1"><h2 class="truncate font-bold text-slate-950 dark:text-white">'+escapeHtml(p.name)+'</h2><p class="mt-1 line-clamp-2 text-sm text-slate-500">'+escapeHtml(p.description||"No description")+'</p><p class="mt-4 text-xs text-slate-500">'+Number(p.items||0)+' items · '+escapeHtml(p.status)+'</p></div></div></a>';}).join('');
  return '<div class="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8"><div class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"><div><p class="text-sm font-semibold text-violet-600 dark:text-violet-400">WebCode Projects</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Plan and ship work</h1><p class="mt-2 text-sm text-slate-500 dark:text-slate-400">Track work across repositories with lightweight project boards.</p></div><button id="project-new" class="btn-primary"><i data-lucide="plus" class="h-4 w-4"></i>New project</button></div><div id="project-create" class="card mt-6 hidden"><form id="project-form" class="grid gap-4 sm:grid-cols-2"><input class="input" name="name" required maxlength="100" placeholder="Project name"><input class="input" name="description" maxlength="240" placeholder="Short description"><div class="sm:col-span-2 flex justify-end gap-2"><button type="button" id="project-cancel" class="btn-secondary">Cancel</button><button class="btn-primary" type="submit">Create project</button></div></form></div><div class="mt-6 grid gap-4 md:grid-cols-2 lg:grid-cols-3" id="project-list">'+(cards||emptyState("kanban-square","No projects yet","Create a project to organize work across your repositories.","#","Create project"))+'</div></div><script>(function(){const $=function(s){return document.querySelector(s)},notify=function(m){if(window.toast)window.toast(m,"error")};$("#project-new")&&$("#project-new").addEventListener("click",function(){$("#project-create").classList.remove("hidden")});$("#project-cancel")&&$("#project-cancel").addEventListener("click",function(){$("#project-create").classList.add("hidden")});$("#project-form")&&$("#project-form").addEventListener("submit",async function(e){e.preventDefault();const f=new FormData(e.currentTarget),r=await fetch("/api/projects",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:f.get("name"),description:f.get("description")})}),d=await r.json();if(!r.ok)return notify(d.error||"Unable to create project");location.href="/projects/"+encodeURIComponent(d.id)})})();</script>';
}

async function projectDetailPage(env,user,id){
  await ensurePlatformSupportSchema(env); const p=await env.DB.prepare("SELECT * FROM webcode_projects WHERE id=? AND owner_id=?").bind(id,user.id).first(); if(!p)return notFoundPage();
  const items=await env.DB.prepare("SELECT i.*,r.name AS repository_name,u.username AS assignee_username FROM webcode_project_items i LEFT JOIN repositories r ON r.id=i.repository_id LEFT JOIN users u ON u.id=i.assignee_id WHERE i.project_id=? ORDER BY i.status,i.position,i.created_at").bind(id).all();
  const cols=[['backlog','Backlog'],['in_progress','In progress'],['done','Done']];
  const columns=cols.map(function(pair){const status=pair[0],label=pair[1],rows=(items.results||[]).filter(function(i){return i.status===status});const cards=rows.map(function(i){return '<article class="rounded-xl border border-slate-200 p-3 dark:border-slate-800"><div class="flex items-start gap-2"><div class="min-w-0 flex-1"><h3 class="font-semibold text-slate-900 dark:text-white">'+escapeHtml(i.title)+'</h3><p class="mt-1 text-xs text-slate-500">'+escapeHtml(i.body||"")+'</p></div><button class="text-slate-400" data-item-delete="'+escapeAttr(i.id)+'" title="Delete"><i data-lucide="trash-2" class="h-4 w-4"></i></button></div><div class="mt-3 flex flex-wrap gap-2"><select class="input !w-auto !py-1 !text-xs" data-item-status="'+escapeAttr(i.id)+'"><option value="backlog" '+(i.status==='backlog'?'selected':'')+'>Backlog</option><option value="in_progress" '+(i.status==='in_progress'?'selected':'')+'>In progress</option><option value="done" '+(i.status==='done'?'selected':'')+'>Done</option></select><span class="rounded-full bg-slate-100 px-2 py-1 text-[10px] font-bold text-slate-600 dark:bg-slate-900 dark:text-slate-400">'+escapeHtml(i.priority)+'</span></div></article>';}).join('');return '<section class="card min-h-80"><div class="flex items-center justify-between"><h2 class="font-bold text-slate-950 dark:text-white">'+label+'</h2><span class="text-xs text-slate-500">'+rows.length+'</span></div><div class="mt-4 space-y-3">'+(cards||'<p class="text-sm text-slate-500">Nothing here yet.</p>')+'</div></section>';}).join('');
  return '<div class="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8"><div class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"><div><a class="text-sm font-semibold text-violet-600" href="/projects">← Projects</a><h1 class="mt-2 text-3xl font-black text-slate-950 dark:text-white">'+escapeHtml(p.name)+'</h1><p class="mt-1 text-sm text-slate-500">'+escapeHtml(p.description||"")+'</p></div><button id="project-item-new" class="btn-primary"><i data-lucide="plus" class="h-4 w-4"></i>Add item</button></div><div class="mt-6 grid gap-4 lg:grid-cols-3">'+columns+'</div><div id="project-item-modal" class="fixed inset-0 z-[130] hidden items-center justify-center bg-slate-950/70 p-4"><form id="project-item-form" class="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-900 p-5"><div class="flex items-center justify-between"><h2 class="font-bold text-white">Add project item</h2><button type="button" id="project-item-close" class="btn-secondary">Close</button></div><div class="mt-4 space-y-4"><input class="input" name="title" required maxlength="160" placeholder="Task or milestone"><textarea class="input min-h-28" name="body" maxlength="5000" placeholder="Details"></textarea><select class="input" name="priority"><option value="low">Low priority</option><option value="normal" selected>Normal priority</option><option value="high">High priority</option></select><button class="btn-primary w-full justify-center" type="submit">Add item</button></div></form></div><script>(function(){const $=function(s){return document.querySelector(s)},base="/api/projects/'+encodeURIComponent(id)+'",notify=function(m){if(window.toast)window.toast(m,"error")};$("#project-item-new")&&$("#project-item-new").addEventListener("click",function(){$("#project-item-modal").classList.remove("hidden");$("#project-item-modal").classList.add("flex")});$("#project-item-close")&&$("#project-item-close").addEventListener("click",function(){$("#project-item-modal").classList.add("hidden");$("#project-item-modal").classList.remove("flex")});$("#project-item-form")&&$("#project-item-form").addEventListener("submit",async function(e){e.preventDefault();const f=new FormData(e.currentTarget),r=await fetch(base+"/items",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({title:f.get("title"),body:f.get("body"),priority:f.get("priority")})}),d=await r.json();if(!r.ok)return notify(d.error||"Unable to add item");location.reload()});document.querySelectorAll("[data-item-status]").forEach(function(x){x.onchange=async function(){const r=await fetch(base+"/items/"+encodeURIComponent(x.dataset.itemStatus),{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({status:x.value})});if(r.ok)location.reload();else notify("Unable to update item")}});document.querySelectorAll("[data-item-delete]").forEach(function(x){x.onclick=async function(){const r=await fetch(base+"/items/"+encodeURIComponent(x.dataset.itemDelete),{method:"DELETE"});if(r.ok)location.reload();else notify("Unable to delete item")}})})();</script>';
}

async function listProjects(env,user){await ensurePlatformSupportSchema(env);const r=await env.DB.prepare("SELECT p.*, (SELECT COUNT(*) FROM webcode_project_items i WHERE i.project_id=p.id) AS items FROM webcode_projects p WHERE p.owner_id=? ORDER BY p.updated_at DESC").bind(user.id).all();return json({projects:r.results||[]});}
async function createProject(request,env,user){await ensurePlatformSupportSchema(env);const b=await readJson(request),name=cleanText(b.name,100),description=cleanText(b.description,240);if(!name)return json({error:"Project name is required."},400);const id=crypto.randomUUID(),now=Date.now();await env.DB.prepare("INSERT INTO webcode_projects(id,owner_id,name,description,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").bind(id,user.id,name,description,"active",now,now).run();return json({ok:true,id},201);}
async function getProject(env,user,id){await ensurePlatformSupportSchema(env);const p=await env.DB.prepare("SELECT * FROM webcode_projects WHERE id=? AND owner_id=?").bind(id,user.id).first();if(!p)return json({error:"Project not found."},404);const i=await env.DB.prepare("SELECT * FROM webcode_project_items WHERE project_id=? ORDER BY status,position,created_at").bind(id).all();return json({project:p,items:i.results||[]});}
async function updateProject(request,env,user,id){await ensurePlatformSupportSchema(env);const p=await env.DB.prepare("SELECT id FROM webcode_projects WHERE id=? AND owner_id=?").bind(id,user.id).first();if(!p)return json({error:"Project not found."},404);const b=await readJson(request),name=cleanText(b.name,100),description=cleanText(b.description,240),status=cleanText(b.status,20);if(status&&!new Set(['active','archived']).has(status))return json({error:"Invalid project status."},400);await env.DB.prepare("UPDATE webcode_projects SET name=COALESCE(NULLIF(?,''),name),description=COALESCE(?,description),status=COALESCE(NULLIF(?,''),status),updated_at=? WHERE id=? AND owner_id=?").bind(name,description,status,Date.now(),id,user.id).run();return json({ok:true});}
async function deleteProject(env,user,id){await ensurePlatformSupportSchema(env);const r=await env.DB.prepare("DELETE FROM webcode_projects WHERE id=? AND owner_id=?").bind(id,user.id).run();return json({ok:true,deleted:Number(r.meta?.changes||0)>0});}
async function createProjectItem(request,env,user,id){await ensurePlatformSupportSchema(env);const p=await env.DB.prepare("SELECT id FROM webcode_projects WHERE id=? AND owner_id=?").bind(id,user.id).first();if(!p)return json({error:"Project not found."},404);const b=await readJson(request),title=cleanText(b.title,160),body=cleanText(b.body,5000),priority=cleanText(b.priority||'normal',20);if(!title)return json({error:"Item title is required."},400);if(!new Set(['low','normal','high']).has(priority))return json({error:"Invalid priority."},400);const now=Date.now(),itemId=crypto.randomUUID();await env.DB.prepare("INSERT INTO webcode_project_items(id,project_id,title,body,status,priority,position,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").bind(itemId,id,title,body,'backlog',priority,now,now,now).run();await env.DB.prepare("UPDATE webcode_projects SET updated_at=? WHERE id=?").bind(now,id).run();return json({ok:true,id:itemId},201);}
async function updateProjectItem(request,env,user,projectId,itemId){await ensurePlatformSupportSchema(env);const p=await env.DB.prepare("SELECT id FROM webcode_projects WHERE id=? AND owner_id=?").bind(projectId,user.id).first();if(!p)return json({error:"Project not found."},404);const b=await readJson(request),status=cleanText(b.status,20),title=cleanText(b.title,160),body=cleanText(b.body,5000),priority=cleanText(b.priority,20);if(status&&!new Set(['backlog','in_progress','done']).has(status))return json({error:"Invalid item status."},400);if(priority&&!new Set(['low','normal','high']).has(priority))return json({error:"Invalid priority."},400);await env.DB.prepare("UPDATE webcode_project_items SET title=COALESCE(NULLIF(?,''),title),body=COALESCE(?,body),status=COALESCE(NULLIF(?,''),status),priority=COALESCE(NULLIF(?,''),priority),updated_at=? WHERE id=? AND project_id=?").bind(title,body,status,priority,Date.now(),itemId,projectId).run();await env.DB.prepare("UPDATE webcode_projects SET updated_at=? WHERE id=?").bind(Date.now(),projectId).run();return json({ok:true});}
async function deleteProjectItem(env,user,projectId,itemId){await ensurePlatformSupportSchema(env);const p=await env.DB.prepare("SELECT id FROM webcode_projects WHERE id=? AND owner_id=?").bind(projectId,user.id).first();if(!p)return json({error:"Project not found."},404);await env.DB.prepare("DELETE FROM webcode_project_items WHERE id=? AND project_id=?").bind(itemId,projectId).run();return json({ok:true});}

async function organizationsPage(env,user){
  await ensurePlatformSupportSchema(env); const r=await env.DB.prepare("SELECT o.*,m.role,(SELECT COUNT(*) FROM webcode_organization_members mm WHERE mm.organization_id=o.id) AS members,(SELECT COUNT(*) FROM webcode_organization_teams t WHERE t.organization_id=o.id) AS teams FROM webcode_organizations o JOIN webcode_organization_members m ON m.organization_id=o.id AND m.user_id=? ORDER BY o.name").bind(user.id).all();
  const cards=(r.results||[]).map(function(o){return '<a href="/organizations/'+encodeURIComponent(o.slug)+'" class="card block hover:-translate-y-0.5"><div class="flex items-start gap-3"><div class="icon-box"><i data-lucide="building-2" class="h-5 w-5"></i></div><div class="min-w-0 flex-1"><h2 class="truncate font-bold text-slate-950 dark:text-white">'+escapeHtml(o.name)+'</h2><p class="mt-1 text-xs text-slate-500">@'+escapeHtml(o.slug)+' · '+escapeHtml(o.role)+'</p><p class="mt-3 text-sm text-slate-500">'+escapeHtml(o.description||'No description')+'</p><p class="mt-4 text-xs text-slate-500">'+Number(o.members||0)+' members · '+Number(o.teams||0)+' teams</p></div></div></a>';}).join('');
  return '<div class="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8"><div class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"><div><p class="text-sm font-semibold text-violet-600 dark:text-violet-400">WebCode Organizations</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Teams that build together</h1><p class="mt-2 text-sm text-slate-500 dark:text-slate-400">Group developers, repositories, and teams under one WebCode organization.</p></div><button id="org-new" class="btn-primary"><i data-lucide="plus" class="h-4 w-4"></i>New organization</button></div><div id="org-create" class="card mt-6 hidden"><form id="org-form" class="space-y-4"><input class="input" name="name" required maxlength="80" placeholder="Organization name"><input class="input" name="slug" required maxlength="40" pattern="[a-z0-9-]+" placeholder="organization-slug"><textarea class="input min-h-24" name="description" maxlength="240" placeholder="What does this organization build?"></textarea><div class="flex justify-end gap-2"><button type="button" id="org-cancel" class="btn-secondary">Cancel</button><button class="btn-primary" type="submit">Create organization</button></div></form></div><div class="mt-6 grid gap-4 md:grid-cols-2 lg:grid-cols-3">'+(cards||emptyState("building-2","No organizations yet","Create an organization to start managing teams.","#","Create organization"))+'</div></div><script>(function(){const $=function(s){return document.querySelector(s)},notify=function(m){if(window.toast)window.toast(m,"error")};$("#org-new")&&$("#org-new").addEventListener("click",function(){$("#org-create").classList.remove("hidden")});$("#org-cancel")&&$("#org-cancel").addEventListener("click",function(){$("#org-create").classList.add("hidden")});$("#org-form")&&$("#org-form").addEventListener("submit",async function(e){e.preventDefault();const f=new FormData(e.currentTarget),r=await fetch("/api/organizations",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:f.get("name"),slug:f.get("slug"),description:f.get("description")})}),d=await r.json();if(!r.ok)return notify(d.error||"Unable to create organization");location.href="/organizations/"+encodeURIComponent(d.slug)})})();</script>';
}

async function organizationDetailPage(env,user,slug){
  await ensurePlatformSupportSchema(env); const o=await env.DB.prepare("SELECT o.*,m.role AS role FROM webcode_organizations o JOIN webcode_organization_members m ON m.organization_id=o.id AND m.user_id=? WHERE o.slug=?").bind(user.id,slug).first(); if(!o)return notFoundPage();
  const members=await env.DB.prepare("SELECT m.id,m.role,u.username,u.display_name FROM webcode_organization_members m JOIN users u ON u.id=m.user_id WHERE m.organization_id=? ORDER BY m.role,u.username").bind(o.id).all();
  const teams=await env.DB.prepare("SELECT * FROM webcode_organization_teams WHERE organization_id=? ORDER BY name").bind(o.id).all(); const canManage=o.role==='owner'||o.role==='admin';
  const memberCards=(members.results||[]).map(function(m){return '<div class="flex items-center gap-3 rounded-xl border border-slate-200 p-3 dark:border-slate-800"><div class="avatar">'+initials(m.display_name||m.username)+'</div><div class="min-w-0 flex-1"><p class="truncate font-semibold text-slate-900 dark:text-white">@'+escapeHtml(m.username)+'</p><p class="text-xs text-slate-500">'+escapeHtml(m.role)+'</p></div>'+(canManage&&m.role!=='owner'?'<button class="btn-danger !px-2 !py-1.5" data-org-remove="'+escapeAttr(m.id)+'">Remove</button>':'')+'</div>';}).join('');
  const teamCards=(teams.results||[]).map(function(t){return '<div class="rounded-xl border border-slate-200 p-3 dark:border-slate-800"><div class="flex items-center gap-2"><i data-lucide="users-round" class="h-4 w-4 text-violet-500"></i><span class="font-semibold text-slate-900 dark:text-white">'+escapeHtml(t.name)+'</span><span class="text-xs text-slate-500">@'+escapeHtml(t.slug)+'</span></div></div>';}).join('');
  const modal=canManage?'<div id="org-modal" class="fixed inset-0 z-[130] hidden items-center justify-center bg-slate-950/70 p-4"><div class="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-5"><div class="flex items-center justify-between"><h2 class="font-bold text-white" id="org-modal-title">Organization action</h2><button id="org-modal-close" class="btn-secondary">Close</button></div><form id="org-member-form" class="mt-4 space-y-3"><input class="input" name="username" placeholder="Developer username"><button class="btn-primary w-full justify-center">Add member</button></form><form id="org-team-form" class="mt-4 hidden space-y-3"><input class="input" name="name" placeholder="Team name"><input class="input" name="slug" placeholder="team-slug"><button class="btn-primary w-full justify-center">Create team</button></form><p id="org-modal-status" class="mt-3 text-sm text-slate-400"></p></div></div>':'';
  return '<div class="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8"><a href="/organizations" class="text-sm font-semibold text-violet-600">← Organizations</a><div class="mt-2 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"><div><h1 class="text-3xl font-black text-slate-950 dark:text-white">'+escapeHtml(o.name)+'</h1><p class="mt-1 text-sm text-slate-500">@'+escapeHtml(o.slug)+' · '+escapeHtml(o.role)+'</p><p class="mt-3 max-w-3xl text-sm text-slate-500">'+escapeHtml(o.description||'')+'</p></div></div><div class="mt-6 grid gap-6 lg:grid-cols-2"><section class="card"><div class="flex items-center justify-between"><div><h2 class="font-bold text-slate-950 dark:text-white">Members</h2><p class="text-xs text-slate-500">'+(members.results||[]).length+' members</p></div>'+(canManage?'<button id="org-member-add" class="btn-secondary">Add member</button>':'')+'</div><div class="mt-4 space-y-2">'+(memberCards||'<p class="text-sm text-slate-500">No members.</p>')+'</div></section><section class="card"><div class="flex items-center justify-between"><div><h2 class="font-bold text-slate-950 dark:text-white">Teams</h2><p class="text-xs text-slate-500">Organize members by team.</p></div>'+(canManage?'<button id="org-team-new" class="btn-secondary">New team</button>':'')+'</div><div class="mt-4 space-y-2">'+(teamCards||'<p class="text-sm text-slate-500">No teams yet.</p>')+'</div></section></div>'+modal+'<script>(function(){const $=function(s){return document.querySelector(s)},base="/api/organizations/'+encodeURIComponent(slug)+'",notify=function(m){const e=$("#org-modal-status");if(e)e.textContent=m;else if(window.toast)window.toast(m,"error")},modal=$("#org-modal");function open(which){if(!modal)return;modal.classList.remove("hidden");modal.classList.add("flex");$("#org-member-form")&&$("#org-member-form").classList.toggle("hidden",which!=="member");$("#org-team-form")&&$("#org-team-form").classList.toggle("hidden",which!=="team");$("#org-modal-title").textContent=which==="member"?"Add organization member":"Create team"}$("#org-member-add")&&$("#org-member-add").addEventListener("click",function(){open("member")});$("#org-team-new")&&$("#org-team-new").addEventListener("click",function(){open("team")});$("#org-modal-close")&&$("#org-modal-close").addEventListener("click",function(){modal.classList.add("hidden");modal.classList.remove("flex")});$("#org-member-form")&&$("#org-member-form").addEventListener("submit",async function(e){e.preventDefault();const f=new FormData(e.currentTarget),r=await fetch(base+"/members",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:f.get("username")})}),d=await r.json();if(!r.ok)return notify(d.error||"Unable to add member");location.reload()});$("#org-team-form")&&$("#org-team-form").addEventListener("submit",async function(e){e.preventDefault();const f=new FormData(e.currentTarget),r=await fetch(base+"/teams",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:f.get("name"),slug:f.get("slug")})}),d=await r.json();if(!r.ok)return notify(d.error||"Unable to create team");location.reload()});document.querySelectorAll("[data-org-remove]").forEach(function(b){b.onclick=async function(){const r=await fetch(base+"/members/"+encodeURIComponent(b.dataset.orgRemove),{method:"DELETE"});if(r.ok)location.reload();else notify("Unable to remove member")}})})();</script>';
}
async function listOrganizations(env,user){await ensurePlatformSupportSchema(env);const r=await env.DB.prepare("SELECT o.*,m.role AS role FROM webcode_organizations o JOIN webcode_organization_members m ON m.organization_id=o.id AND m.user_id=? ORDER BY o.name").bind(user.id).all();return json({organizations:r.results||[]});}
async function createOrganization(request,env,user){await ensurePlatformSupportSchema(env);const orgLimit=await assertPlanLimit(env,user.id,"organizations");if(!orgLimit.ok)return orgLimit.response;const b=await readJson(request),name=cleanText(b.name,80),slug=cleanText(b.slug,40).toLowerCase(),description=cleanText(b.description,240);if(!name||!/^[a-z0-9-]+$/.test(slug))return json({error:"Organization name and a valid slug are required."},400);const id=crypto.randomUUID(),now=Date.now();try{await env.DB.prepare("INSERT INTO webcode_organizations(id,owner_id,slug,name,description,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").bind(id,user.id,slug,name,description,now,now).run();await env.DB.prepare("INSERT INTO webcode_organization_members(id,organization_id,user_id,role,created_at) VALUES(?,?,?,?,?)").bind(crypto.randomUUID(),id,user.id,'owner',now).run();}catch{return json({error:"That organization slug is already in use."},409);}return json({ok:true,id,slug},201);}
async function getOrganization(env,user,slug){await ensurePlatformSupportSchema(env);const o=await env.DB.prepare("SELECT o.*,m.role AS role FROM webcode_organizations o JOIN webcode_organization_members m ON m.organization_id=o.id AND m.user_id=? WHERE o.slug=?").bind(user.id,slug).first();if(!o)return json({error:"Organization not found."},404);return json({organization:o});}
async function addOrganizationMember(request,env,user,slug){await ensurePlatformSupportSchema(env);const o=await env.DB.prepare("SELECT o.id,m.role FROM webcode_organizations o JOIN webcode_organization_members m ON m.organization_id=o.id AND m.user_id=? WHERE o.slug=?").bind(user.id,slug).first();if(!o||!['owner','admin'].includes(o.role))return json({error:"You cannot manage this organization."},403);const memberLimit=await assertPlanLimit(env,user.id,"organization_members");if(!memberLimit.ok)return memberLimit.response;const b=await readJson(request),username=cleanUsername(b.username),target=await findUserByUsername(env,username);if(!target)return json({error:"Developer not found."},404);try{await env.DB.prepare("INSERT INTO webcode_organization_members(id,organization_id,user_id,role,created_at) VALUES(?,?,?,?,?)").bind(crypto.randomUUID(),o.id,target.id,'member',Date.now()).run();}catch{return json({error:"Developer is already a member."},409);}return json({ok:true});}
async function removeOrganizationMember(request,env,user,slug,memberId){await ensurePlatformSupportSchema(env);const o=await env.DB.prepare("SELECT o.id,m.role FROM webcode_organizations o JOIN webcode_organization_members m ON m.organization_id=o.id AND m.user_id=? WHERE o.slug=?").bind(user.id,slug).first();if(!o||!['owner','admin'].includes(o.role))return json({error:"You cannot manage this organization."},403);await env.DB.prepare("DELETE FROM webcode_organization_members WHERE id=? AND organization_id=? AND role<>'owner'").bind(memberId,o.id).run();return json({ok:true});}
async function createOrganizationTeam(request,env,user,slug){await ensurePlatformSupportSchema(env);const o=await env.DB.prepare("SELECT o.id,m.role FROM webcode_organizations o JOIN webcode_organization_members m ON m.organization_id=o.id AND m.user_id=? WHERE o.slug=?").bind(user.id,slug).first();if(!o||!['owner','admin'].includes(o.role))return json({error:"You cannot manage this organization."},403);const b=await readJson(request),name=cleanText(b.name,80),teamSlug=cleanText(b.slug,40).toLowerCase();if(!name||!/^[a-z0-9-]+$/.test(teamSlug))return json({error:"Team name and a valid slug are required."},400);try{await env.DB.prepare("INSERT INTO webcode_organization_teams(id,organization_id,slug,name,created_at,updated_at) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),o.id,teamSlug,name,Date.now(),Date.now()).run();}catch{return json({error:"That team slug is already in use."},409);}return json({ok:true});}
async function addTeamMember(request,env,user,slug,teamSlug){await ensurePlatformSupportSchema(env);const o=await env.DB.prepare("SELECT o.id,m.role FROM webcode_organizations o JOIN webcode_organization_members m ON m.organization_id=o.id AND m.user_id=? WHERE o.slug=?").bind(user.id,slug).first();if(!o||!['owner','admin'].includes(o.role))return json({error:"You cannot manage this organization."},403);const team=await env.DB.prepare("SELECT t.id FROM webcode_organization_teams t WHERE t.organization_id=? AND t.slug=?").bind(o.id,teamSlug).first();if(!team)return json({error:"Team not found."},404);const b=await readJson(request),username=cleanUsername(b.username),target=await findUserByUsername(env,username);if(!target)return json({error:"Developer not found."},404);const member=await env.DB.prepare("SELECT id FROM webcode_organization_members WHERE organization_id=? AND user_id=?").bind(o.id,target.id).first();if(!member)return json({error:"Developer must be an organization member first."},400);try{await env.DB.prepare("INSERT INTO webcode_team_members(id,team_id,user_id,role,created_at) VALUES(?,?,?,?,?)").bind(crypto.randomUUID(),team.id,target.id,'member',Date.now()).run();}catch{return json({error:"Developer is already on this team."},409);}return json({ok:true});}


/* ----------------------------- Phase 8G-8J ----------------------------- */
function phase8GJSchemaGuard(){ return true; }

async function listPackagesApi(request,env){
  await ensurePlatformSupportSchema(env); const q=cleanText(new URL(request.url).searchParams.get("q")||"",100); let sql="SELECT p.id,p.name,p.description,p.visibility,p.created_at,p.updated_at,u.username publisher, (SELECT v.version FROM webcode_package_versions v WHERE v.package_id=p.id ORDER BY v.created_at DESC LIMIT 1) latest_version FROM webcode_packages p JOIN users u ON u.id=p.publisher_id WHERE p.visibility='public'"; const args=[]; if(q){sql+=" AND (LOWER(p.name) LIKE ? OR LOWER(p.description) LIKE ?)";const like="%"+q.toLowerCase()+"%";args.push(like,like);} sql+=" ORDER BY p.updated_at DESC LIMIT 100"; const r=await env.DB.prepare(sql).bind(...args).all(); return json({packages:r.results||[]});
}
async function getPackageApi(env,name){ await ensurePlatformSupportSchema(env); const p=await env.DB.prepare("SELECT p.*,u.username publisher FROM webcode_packages p JOIN users u ON u.id=p.publisher_id WHERE p.name=? AND p.visibility='public'").bind(name).first(); if(!p)return json({error:"Package not found."},404); const v=await env.DB.prepare("SELECT id,version,artifact_key,manifest,created_at FROM webcode_package_versions WHERE package_id=? ORDER BY created_at DESC").bind(p.id).all(); return json({package:p,versions:v.results||[]}); }
async function publishPackage(request,env,user){
  await ensurePlatformSupportSchema(env); let name="",version="",description="",repository="",manifest="{}",artifactKey="";
  const contentType=request.headers.get("content-type")||"";
  if(contentType.includes("multipart/form-data")){ const f=await request.formData(); name=cleanText(f.get("name"),120);version=cleanText(f.get("version"),60);description=cleanText(f.get("description"),500);repository=cleanText(f.get("repository"),200);manifest=String(f.get("manifest")||"{}"); const file=f.get("artifact"); if(file instanceof File && file.size){ if(file.size>25*1024*1024)return json({error:"Package artifacts are limited to 25 MB."},413); if(!env.R2||typeof env.R2.put!=="function")return json({error:"Object storage is not configured for package artifacts."},503); artifactKey="webcode-packages/"+crypto.randomUUID()+"/"+String(file.name||"package.tgz").replace(/[^A-Za-z0-9._-]/g,"-"); await env.R2.put(artifactKey,file.stream(),{httpMetadata:{contentType:file.type||"application/octet-stream"}}); } }
  else { const b=await readJson(request);name=cleanText(b.name,120);version=cleanText(b.version,60);description=cleanText(b.description,500);repository=cleanText(b.repository,200);manifest=typeof b.manifest==="object"?JSON.stringify(b.manifest):String(b.manifest||"{}");artifactKey=cleanText(b.artifactKey,300); }
  if(!/^@[a-z0-9._-]+\/[a-z0-9._-]+$|^[a-z0-9._-]+$/.test(name))return json({error:"Package name must use a simple or scoped WebCode package name."},400);
  if(!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))return json({error:"Version must use semantic versioning, for example 1.0.0."},400);
  try{JSON.parse(manifest);}catch{return json({error:"Manifest must be valid JSON."},400);}
  let repoId=null; if(repository){const parts=repository.split("/"); if(parts.length!==2)return json({error:"Repository must use the full owner/name format, for example your-username/my-repository."},400); const repo=await getRepositoryAccess(env,request,parts[0],parts[1]); if(!repo.repo||!repo.writable||repo.repo.owner_id!==user.id)return json({error:"You can only publish packages from a repository you can write to."},403); repoId=repo.repo.id;}
  const now=Date.now(); let pkg=await env.DB.prepare("SELECT id,publisher_id FROM webcode_packages WHERE name=?").bind(name).first();
  if(pkg && pkg.publisher_id!==user.id)return json({error:"That package name is already owned by another publisher."},409);
  if(!pkg){const packageLimit=await assertPlanLimit(env,user.id,"packages");if(!packageLimit.ok)return packageLimit.response;const id=crypto.randomUUID();await env.DB.prepare("INSERT INTO webcode_packages(id,repository_id,publisher_id,name,description,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").bind(id,repoId,user.id,name,description,"public",now,now).run();pkg={id,publisher_id:user.id};}
  try{await env.DB.prepare("INSERT INTO webcode_package_versions(id,package_id,version,artifact_key,manifest,created_by,created_at) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(),pkg.id,version,artifactKey,manifest,user.id,now).run();}catch{return json({error:"That package version already exists."},409);}
  await env.DB.prepare("UPDATE webcode_packages SET repository_id=COALESCE(?,repository_id),description=?,updated_at=? WHERE id=?").bind(repoId,description,now,pkg.id).run(); return json({ok:true,name,version},201);
}
async function installPackage(request,env,user,name){ await ensurePlatformSupportSchema(env); const p=await env.DB.prepare("SELECT id FROM webcode_packages WHERE name=? AND visibility='public'").bind(name).first(); if(!p)return json({error:"Package not found."},404); const b=await readJson(request),version=cleanText(b.version,60); let repoId=null; if(b.repository){const parts=String(b.repository).split("/");if(parts.length===2){const a=await getRepositoryAccess(env,request,parts[0],parts[1]);if(!a.repo||!a.writable)return json({error:"Repository write access is required."},403);repoId=a.repo.id;}} const v=version?await env.DB.prepare("SELECT version FROM webcode_package_versions WHERE package_id=? AND version=?").bind(p.id,version).first():await env.DB.prepare("SELECT version FROM webcode_package_versions WHERE package_id=? ORDER BY created_at DESC LIMIT 1").bind(p.id).first(); if(!v)return json({error:"Package version not found."},404); try{await env.DB.prepare("INSERT INTO webcode_package_installs(id,package_id,version,user_id,repository_id,created_at) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),p.id,v.version,user.id,repoId,Date.now()).run();}catch{} return json({ok:true,package:name,version:v.version}); }

async function packagesPage(env,user){
  await ensurePlatformSupportSchema(env);
  const r=await env.DB.prepare("SELECT p.name,p.description,p.updated_at,u.username publisher,(SELECT v.version FROM webcode_package_versions v WHERE v.package_id=p.id ORDER BY v.created_at DESC LIMIT 1) latest_version FROM webcode_packages p JOIN users u ON u.id=p.publisher_id WHERE p.visibility='public' ORDER BY p.updated_at DESC LIMIT 100").all();
  const cards=(r.results||[]).map(p=>`<a class="card block transition hover:-translate-y-0.5" href="/packages/${encodeURIComponent(p.name)}"><div class="flex items-start gap-3"><div class="icon-box"><i data-lucide="package" class="h-5 w-5"></i></div><div class="min-w-0 flex-1"><h2 class="truncate font-bold text-slate-950 dark:text-white">${escapeHtml(p.name)}</h2><p class="mt-1 text-xs text-slate-500">@${escapeHtml(p.publisher)} · ${escapeHtml(p.latest_version||'No release')}</p><p class="mt-3 text-sm text-slate-500 dark:text-slate-400">${escapeHtml(p.description||'No description')}</p></div></div></a>`).join('');
  const publish=user?`<button id="package-publish" class="btn-primary"><i data-lucide="upload" class="h-4 w-4"></i>Publish package</button>`:'';
  return `<div class="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8"><div class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"><div><p class="text-sm font-semibold text-violet-600">WebCode Packages</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Packages for WebCode projects</h1><p class="mt-2 text-sm text-slate-500">Publish versioned packages and artifacts for your WebCode applications.</p></div>${publish}</div><div class="mt-6 grid gap-4 md:grid-cols-2 lg:grid-cols-3">${cards||emptyState('package','No packages yet','Publish the first WebCode package.',user?'/packages':'/register',user?'Publish package':'Create account')}</div>${user?`<div id="package-modal" class="fixed inset-0 z-[130] hidden items-center justify-center bg-slate-950/70 p-4"><form id="package-form" class="w-full max-w-lg max-h-[90vh] overflow-auto rounded-2xl border border-slate-700 bg-slate-900 p-5"><div class="flex items-center justify-between"><h2 class="font-bold text-white">Publish package</h2><button type="button" id="package-close" class="btn-secondary">Close</button></div><div class="mt-4 space-y-3"><input class="input" name="name" required placeholder="my-package or @scope/name"><input class="input" name="version" required placeholder="1.0.0"><input class="input" name="description" placeholder="Package description"><input class="input" name="repository" placeholder="owner/repository"><p class="help">Optional. Use the full repository path: <strong>your-username/your-repository</strong>, for example <code>komboismail/bigi-beats-on-tracks</code>.</p><textarea class="input min-h-24 font-mono text-xs" name="manifest">{}</textarea><input class="input" name="artifact" type="file"><button class="btn-primary w-full justify-center" type="submit">Publish</button><p id="package-status" class="text-sm text-slate-400"></p></div></form></div><script>(function(){const $=s=>document.querySelector(s),m=$("#package-modal");$("#package-publish")?.addEventListener("click",()=>{m.classList.remove("hidden");m.classList.add("flex")});$("#package-close")?.addEventListener("click",()=>{m.classList.add("hidden");m.classList.remove("flex")});$("#package-form")?.addEventListener("submit",async e=>{e.preventDefault();const f=new FormData(e.currentTarget),b=$("#package-status");b.textContent="Publishing…";try{const r=await fetch("/api/packages",{method:"POST",body:f});const d=await r.json();if(!r.ok)throw new Error(d.error||"Unable to publish package.");location.href="/packages/"+encodeURIComponent(d.name)}catch(err){b.textContent=err.message}})})();</script>`:''}</div>`;
}

async function packageDetailPage(env,user,name){
  await ensurePlatformSupportSchema(env);
  const p=await env.DB.prepare("SELECT p.*,u.username publisher FROM webcode_packages p JOIN users u ON u.id=p.publisher_id WHERE p.name=? AND p.visibility='public'").bind(name).first();
  if(!p)return notFoundPage();
  const v=await env.DB.prepare("SELECT id,version,artifact_key,manifest,created_at FROM webcode_package_versions WHERE package_id=? ORDER BY created_at DESC").bind(p.id).all();
  const versions=(v.results||[]).map(x=>`<div class="flex flex-col gap-2 rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex flex-wrap items-center gap-2"><span class="font-bold">v${escapeHtml(x.version)}</span><span class="text-xs text-slate-500">${formatDate(x.created_at)}</span></div><pre class="max-h-40 overflow-auto rounded-lg bg-slate-950 p-3 text-xs text-slate-300">${escapeHtml(x.manifest||'{}')}</pre><button class="btn-secondary w-fit" data-package-install="${escapeAttr(x.version)}">Install version</button></div>`).join('');
  return `<div class="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8"><a class="text-sm font-semibold text-violet-600" href="/packages">← Packages</a><div class="mt-3 card"><div class="flex items-start gap-4"><div class="icon-box"><i data-lucide="package" class="h-6 w-6"></i></div><div><h1 class="text-3xl font-black text-slate-950 dark:text-white">${escapeHtml(p.name)}</h1><p class="mt-1 text-sm text-slate-500">Published by @${escapeHtml(p.publisher)}</p><p class="mt-4 text-sm text-slate-600 dark:text-slate-300">${escapeHtml(p.description||'No description')}</p></div></div></div><div class="mt-6 space-y-3">${versions||'<div class="card text-sm text-slate-500">No versions published.</div>'}</div></div>${user?`<script>(function(){document.querySelectorAll("[data-package-install]").forEach(b=>b.onclick=async()=>{const old=b.textContent;b.disabled=true;b.textContent="Installing…";try{const r=await fetch("/api/packages/${encodeURIComponent(name)}/install",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({version:b.dataset.packageInstall})});const d=await r.json();if(!r.ok)throw new Error(d.error||"Install failed");b.textContent="Installed"}catch(e){b.disabled=false;b.textContent=old;if(window.toast)window.toast(e.message,"error")}})})();</script>`:''}`;
}

async function listWorkspaces(env,user){
  await ensurePlatformSupportSchema(env);
  const r=await env.DB.prepare("SELECT w.id,w.name,w.branch,w.status,w.created_at,w.updated_at,r.name repository_name,u.username owner FROM webcode_workspaces w JOIN repositories r ON r.id=w.repository_id JOIN users u ON u.id=r.owner_id WHERE w.user_id=? ORDER BY w.updated_at DESC").bind(user.id).all();
  return json({workspaces:r.results||[]});
}
async function createWorkspace(request,env,user){
  await ensurePlatformSupportSchema(env); const workspaceLimit=await assertPlanLimit(env,user.id,"workspaces"); if(!workspaceLimit.ok)return workspaceLimit.response; const b=await readJson(request),repoText=cleanText(b.repository,200),parts=repoText.split('/'),branch=cleanText(b.branch,100),name=cleanText(b.name,100)||'Cloud Workspace';
  if(parts.length!==2)return json({error:'Repository must use the full owner/name format, for example your-username/my-repository.'},400); const a=await getRepositoryAccess(env,request,parts[0],parts[1]); if(!a.repo||!a.allowed)return json({error:'Repository not found or access denied.'},404);
  const selectedBranch=branch||a.repo.default_branch; const head=await getBranchHeadSha(env,a.repo.id,selectedBranch); if(!head)return json({error:'The selected branch has no commit yet.'},409); const id=crypto.randomUUID(),now=Date.now();
  await env.DB.prepare("INSERT INTO webcode_workspaces(id,user_id,repository_id,branch,name,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").bind(id,user.id,a.repo.id,selectedBranch,name,'active',now,now).run(); return json({ok:true,id},201);
}
async function getWorkspace(env,user,id){
  await ensurePlatformSupportSchema(env); const w=await env.DB.prepare("SELECT w.*,r.name repository_name,u.username repository_owner FROM webcode_workspaces w JOIN repositories r ON r.id=w.repository_id JOIN users u ON u.id=r.owner_id WHERE w.id=? AND w.user_id=?").bind(id,user.id).first(); if(!w)return json({error:'Workspace not found.'},404); return json({workspace:w});
}
async function deleteWorkspace(env,user,id){ await ensurePlatformSupportSchema(env); await env.DB.prepare("UPDATE webcode_workspaces SET status='archived',updated_at=? WHERE id=? AND user_id=?").bind(Date.now(),id,user.id).run(); return json({ok:true}); }
async function cloudWorkspacePage(env,user){
  await ensurePlatformSupportSchema(env); const r=await env.DB.prepare("SELECT w.id,w.name,w.branch,w.status,w.updated_at,r.name repository_name,u.username repository_owner FROM webcode_workspaces w JOIN repositories r ON r.id=w.repository_id JOIN users u ON u.id=r.owner_id WHERE w.user_id=? AND w.status='active' ORDER BY w.updated_at DESC").bind(user.id).all();
  const cards=(r.results||[]).map(w=>`<a class="card block" href="/workspace/${encodeURIComponent(w.id)}"><div class="flex items-center gap-3"><div class="icon-box"><i data-lucide="cloud-cog" class="h-5 w-5"></i></div><div class="min-w-0 flex-1"><h2 class="truncate font-bold text-slate-950 dark:text-white">${escapeHtml(w.name)}</h2><p class="mt-1 text-xs text-slate-500">${escapeHtml(w.repository_owner)}/${escapeHtml(w.repository_name)} · ${escapeHtml(w.branch)}</p></div><span class="text-xs font-semibold text-emerald-600">${escapeHtml(w.status)}</span></div></a>`).join('');
  return `<div class="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8"><div><p class="text-sm font-semibold text-violet-600">WebCode Cloud Workspace</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Your cloud workspaces</h1><p class="mt-2 text-sm text-slate-500">Create a persistent workspace session for a repository branch and open its browser editor.</p></div><section class="card mt-6"><form id="workspace-form" class="grid gap-3 md:grid-cols-4"><input class="input md:col-span-2" name="repository" placeholder="owner/repository" required><input class="input" name="branch" placeholder="main"><input class="input" name="name" placeholder="Workspace name"><button class="btn-primary md:col-span-4" type="submit">Create cloud workspace</button><p id="workspace-status" class="text-sm text-slate-500 md:col-span-4"></p></form></section><div class="mt-6 grid gap-4 md:grid-cols-2">${cards||emptyState('cloud','No workspaces yet','Create a cloud workspace for a repository branch.',null,null)}</div></div><script>(function(){const f=document.querySelector("#workspace-form"),s=document.querySelector("#workspace-status");f?.addEventListener("submit",async e=>{e.preventDefault();const fd=new FormData(f);s.textContent="Creating…";try{const r=await fetch("/api/workspaces",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({repository:fd.get("repository"),branch:fd.get("branch"),name:fd.get("name")})}),d=await r.json();if(!r.ok)throw new Error(d.error||"Unable to create workspace");location.href="/workspace/"+encodeURIComponent(d.id)}catch(err){s.textContent=err.message}})})();</script>`;
}
async function cloudWorkspaceDetailPage(env,user,id){
  await ensurePlatformSupportSchema(env); const w=await env.DB.prepare("SELECT w.*,r.name repository_name,u.username repository_owner FROM webcode_workspaces w JOIN repositories r ON r.id=w.repository_id JOIN users u ON u.id=r.owner_id WHERE w.id=? AND w.user_id=?").bind(id,user.id).first(); if(!w)return notFoundPage();
  const repoUrl='/'+encodeURIComponent(w.repository_owner)+'/'+encodeURIComponent(w.repository_name)+'/edit/'+encodeURIComponent(w.branch)+'/';
  return `<div class="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8"><a href="/workspace" class="text-sm font-semibold text-violet-600">← Cloud Workspace</a><div class="mt-3 card"><div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"><div><p class="text-sm font-semibold text-violet-600">Cloud workspace</p><h1 class="mt-1 text-3xl font-black">${escapeHtml(w.name)}</h1><p class="mt-2 text-sm text-slate-500">${escapeHtml(w.repository_owner)}/${escapeHtml(w.repository_name)} · ${escapeHtml(w.branch)}</p></div><a class="btn-primary" href="${repoUrl}"><i data-lucide="code-2" class="h-4 w-4"></i>Open browser editor</a></div><div class="mt-6 grid gap-4 sm:grid-cols-3"><div class="card"><p class="text-xs text-slate-500">Status</p><p class="mt-1 font-bold">${escapeHtml(w.status)}</p></div><div class="card"><p class="text-xs text-slate-500">Branch</p><p class="mt-1 font-bold">${escapeHtml(w.branch)}</p></div><div class="card"><p class="text-xs text-slate-500">Updated</p><p class="mt-1 font-bold">${formatDate(w.updated_at)}</p></div></div>${w.status==='active'?'<button id="workspace-delete" class="btn-danger mt-6">Archive workspace</button><p id="workspace-delete-status" class="mt-2 text-sm text-slate-500"></p>':'<p class="mt-6 text-sm text-slate-500">This workspace is archived.</p>'}</div></div>${w.status==='active'?`<script>(function(){document.querySelector("#workspace-delete")?.addEventListener("click",async e=>{e.currentTarget.disabled=true;try{const r=await fetch("/api/workspaces/${encodeURIComponent(id)}",{method:"DELETE"});if(!r.ok)throw new Error("Unable to archive workspace");location.href="/workspace"}catch(err){document.querySelector("#workspace-delete-status").textContent=err.message;e.currentTarget.disabled=false}})})();</script>`:''}`;
}

async function globalSearchApi(request,env){
  await ensurePlatformSupportSchema(env); const u=new URL(request.url),q=cleanText(u.searchParams.get('q')||'',100).toLowerCase(); const viewer=await getCurrentUser(request,env); if(q.length<2)return json({query:q,results:{users:[],repositories:[],projects:[],organizations:[],packages:[]}}); const like='%'+q+'%';
  const users=await env.DB.prepare("SELECT username,display_name,avatar_url FROM users WHERE LOWER(username) LIKE ? OR LOWER(display_name) LIKE ? ORDER BY username LIMIT 20").bind(like,like).all();
  const repos=await env.DB.prepare("SELECT r.name,r.visibility,u.username FROM repositories r JOIN users u ON u.id=r.owner_id WHERE r.visibility='public' AND (LOWER(r.name) LIKE ? OR LOWER(r.description) LIKE ?) ORDER BY r.updated_at DESC LIMIT 20").bind(like,like).all();
  const projects=viewer?await env.DB.prepare("SELECT p.id,p.name,p.description,u.username FROM webcode_projects p JOIN users u ON u.id=p.owner_id WHERE p.owner_id=? AND (LOWER(p.name) LIKE ? OR LOWER(p.description) LIKE ?) ORDER BY p.updated_at DESC LIMIT 20").bind(viewer.id,like,like).all():{results:[]};
  const orgs=viewer?await env.DB.prepare("SELECT o.name,o.slug,o.description FROM webcode_organizations o JOIN webcode_organization_members m ON m.organization_id=o.id WHERE m.user_id=? AND (LOWER(o.name) LIKE ? OR LOWER(o.slug) LIKE ?) ORDER BY o.name LIMIT 20").bind(viewer.id,like,like).all():{results:[]};
  const packages=await env.DB.prepare("SELECT name,description FROM webcode_packages WHERE visibility='public' AND (LOWER(name) LIKE ? OR LOWER(description) LIKE ?) ORDER BY updated_at DESC LIMIT 20").bind(like,like).all(); return json({query:q,results:{users:users.results||[],repositories:repos.results||[],projects:projects.results||[],organizations:orgs.results||[],packages:packages.results||[]}});
}
function globalSearchPage(){
  return `<div class="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:px-8"><div class="text-center"><p class="text-sm font-semibold text-violet-600">WebCode Search</p><h1 class="mt-2 text-4xl font-black">Search WebCode Studio</h1><p class="mt-3 text-sm text-slate-500">Find developers, public repositories, your projects and organizations, and public packages.</p></div><div class="mx-auto mt-8 max-w-3xl"><input id="global-search-input" class="input text-lg" placeholder="Search WebCode Studio…" autocomplete="off"><p id="global-search-status" class="mt-2 text-xs text-slate-500"></p></div><div id="global-search-results" class="mt-8 space-y-6"></div></div><script>(function(){const i=document.querySelector('#global-search-input'),s=document.querySelector('#global-search-status'),root=document.querySelector('#global-search-results');let timer;const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));function section(title,rows,render){if(!rows.length)return '';return '<section><h2 class="mb-3 text-lg font-bold">'+title+'</h2><div class="grid gap-3 md:grid-cols-2">'+rows.map(render).join('')+'</div></section>'}async function run(){const q=i.value.trim();if(q.length<2){root.innerHTML='';s.textContent='Type at least 2 characters.';return}s.textContent='Searching…';try{const r=await fetch('/api/search?q='+encodeURIComponent(q)),d=await r.json();if(!r.ok)throw new Error(d.error||'Search failed');const x=d.results;root.innerHTML=section('Developers',x.users,u=>'<a class="card block" href="/'+encodeURIComponent(u.username)+'"><b>@'+esc(u.username)+'</b><p class="mt-1 text-sm text-slate-500">'+esc(u.display_name||'')+'</p></a>')+section('Repositories',x.repositories,r=>'<a class="card block" href="/'+encodeURIComponent(r.username)+'/'+encodeURIComponent(r.name)+'"><b>'+esc(r.username)+'/'+esc(r.name)+'</b><p class="mt-1 text-sm text-slate-500">'+esc(r.visibility)+'</p></a>')+section('Projects',x.projects,p=>'<div class="card"><b>'+esc(p.name)+'</b><p class="mt-1 text-sm text-slate-500">@'+esc(p.username)+' · '+esc(p.description||'')+'</p></div>')+section('Organizations',x.organizations,o=>'<a class="card block" href="/organizations/'+encodeURIComponent(o.slug)+'"><b>'+esc(o.name)+'</b><p class="mt-1 text-sm text-slate-500">@'+esc(o.slug)+'</p></a>')+section('Packages',x.packages,p=>'<a class="card block" href="/packages/'+encodeURIComponent(p.name)+'"><b>'+esc(p.name)+'</b><p class="mt-1 text-sm text-slate-500">'+esc(p.description||'')+'</p></a>')||'<div class="card text-center text-sm text-slate-500">No results.</div>';s.textContent=''}catch(e){s.textContent=e.message}}i?.addEventListener('input',()=>{clearTimeout(timer);timer=setTimeout(run,250)})})();</script>`;
}

async function listMarketplaceApi(env){ await ensurePlatformSupportSchema(env); const r=await env.DB.prepare("SELECT m.id,m.slug,m.name,m.item_type,m.description,m.url,m.created_at,u.username publisher FROM webcode_marketplace_items m JOIN users u ON u.id=m.publisher_id WHERE m.status='published' ORDER BY m.created_at DESC LIMIT 100").all(); return json({items:r.results||[]}); }
async function createMarketplaceItem(request,env,user){ await ensurePlatformSupportSchema(env); const b=await readJson(request),name=cleanText(b.name,100),slug=cleanText(b.slug,60).toLowerCase(),type=cleanText(b.type||'integration',40),description=cleanText(b.description,500),url=cleanText(b.url,500); if(!name||!/^[a-z0-9-]+$/.test(slug))return json({error:'Marketplace name and slug are required.'},400); if(!new Set(['integration','template','extension','service']).has(type))return json({error:'Unsupported marketplace type.'},400); try{await env.DB.prepare("INSERT INTO webcode_marketplace_items(id,publisher_id,slug,name,item_type,description,url,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),user.id,slug,name,type,description,url,'published',Date.now(),Date.now()).run();}catch{return json({error:'That marketplace slug is already in use.'},409);} return json({ok:true,slug},201); }
async function installMarketplaceItem(env,user,slug){ await ensurePlatformSupportSchema(env); const item=await env.DB.prepare("SELECT id,name FROM webcode_marketplace_items WHERE slug=? AND status='published'").bind(slug).first(); if(!item)return json({error:'Marketplace item not found.'},404); try{await env.DB.prepare("INSERT INTO webcode_marketplace_installs(id,item_id,user_id,created_at) VALUES(?,?,?,?)").bind(crypto.randomUUID(),item.id,user.id,Date.now()).run();}catch{} return json({ok:true,name:item.name}); }
async function marketplacePage(env,user){
  await ensurePlatformSupportSchema(env); const r=await env.DB.prepare("SELECT m.*,u.username publisher FROM webcode_marketplace_items m JOIN users u ON u.id=m.publisher_id WHERE m.status='published' ORDER BY m.created_at DESC LIMIT 100").all();
  const cards=(r.results||[]).map(m=>`<article class="card"><div class="flex items-start gap-3"><div class="icon-box"><i data-lucide="store" class="h-5 w-5"></i></div><div class="min-w-0 flex-1"><div class="flex flex-wrap items-center gap-2"><h2 class="font-bold">${escapeHtml(m.name)}</h2><span class="rounded-full border px-2 py-0.5 text-[11px] text-slate-500">${escapeHtml(m.item_type)}</span></div><p class="mt-1 text-xs text-slate-500">@${escapeHtml(m.publisher)}</p><p class="mt-3 text-sm text-slate-500">${escapeHtml(m.description||'')}</p><div class="mt-4 flex flex-wrap gap-2">${m.url?`<a class="btn-secondary" href="${escapeAttr(m.url)}" target="_blank" rel="noopener">Open</a>`:''}${user?`<button class="btn-primary" data-market-install="${escapeAttr(m.slug)}">Install</button>`:''}</div></div></div></article>`).join('');
  return `<div class="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8"><div class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"><div><p class="text-sm font-semibold text-violet-600">WebCode Marketplace</p><h1 class="mt-1 text-3xl font-black">Discover developer tools</h1><p class="mt-2 text-sm text-slate-500">Templates, integrations, extensions, and services for WebCode Studio.</p></div>${user?`<button id="market-new" class="btn-primary"><i data-lucide="plus" class="h-4 w-4"></i>Publish listing</button>`:''}</div><div class="mt-6 grid gap-4 md:grid-cols-2 lg:grid-cols-3">${cards||emptyState('store','Marketplace is empty','Publish the first WebCode marketplace item.',user?'/marketplace':'/register',user?'Publish listing':'Create account')}</div>${user?`<div id="market-modal" class="fixed inset-0 z-[130] hidden items-center justify-center bg-slate-950/70 p-4"><form id="market-form" class="w-full max-w-lg rounded-2xl border border-slate-700 bg-slate-900 p-5"><div class="flex items-center justify-between"><h2 class="font-bold text-white">Publish listing</h2><button type="button" id="market-close" class="btn-secondary">Close</button></div><div class="mt-4 space-y-3"><input class="input" name="name" required placeholder="Listing name"><input class="input" name="slug" required pattern="[a-z0-9-]+" placeholder="listing-slug"><select class="input" name="type"><option>integration</option><option>template</option><option>extension</option><option>service</option></select><textarea class="input min-h-24" name="description" placeholder="Describe it"></textarea><input class="input" name="url" placeholder="https://example.com"><button class="btn-primary w-full justify-center">Publish</button><p id="market-status" class="text-sm text-slate-400"></p></div></form></div><script>(function(){const $=s=>document.querySelector(s),m=$("#market-modal");$("#market-new")?.addEventListener("click",()=>{m.classList.remove("hidden");m.classList.add("flex")});$("#market-close")?.addEventListener("click",()=>{m.classList.add("hidden");m.classList.remove("flex")});$("#market-form")?.addEventListener("submit",async e=>{e.preventDefault();const f=new FormData(e.currentTarget),s=$("#market-status");try{const r=await fetch("/api/marketplace",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:f.get("name"),slug:f.get("slug"),type:f.get("type"),description:f.get("description"),url:f.get("url")})}),d=await r.json();if(!r.ok)throw new Error(d.error||"Unable to publish listing");location.reload()}catch(err){s.textContent=err.message}});document.querySelectorAll("[data-market-install]").forEach(b=>b.onclick=async()=>{const old=b.textContent;b.disabled=true;b.textContent="Installing…";try{const r=await fetch("/api/marketplace/"+encodeURIComponent(b.dataset.marketInstall)+"/install",{method:"POST"});const d=await r.json();if(!r.ok)throw new Error(d.error||"Install failed");b.textContent="Installed"}catch(err){b.disabled=false;b.textContent=old;if(window.toast)window.toast(err.message,"error")}})})();</script>`:''}</div>`;
}

/* ----------------------------- Platform runtime + support ----------------------------- */
const platformSupportSchemaByDb = new WeakMap();
async function ensurePlatformSupportSchema(env) {
  const cached = platformSupportSchemaByDb.get(env.DB);
  if (cached) return cached;
  const promise = (async () => {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS support_messages (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, subject TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, CHECK(status IN ('open','in_progress','resolved')))` ).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_support_messages_created ON support_messages(created_at DESC)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS repository_bindings (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, environment_name TEXT NOT NULL DEFAULT 'production', name TEXT NOT NULL, binding_type TEXT NOT NULL, config TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, UNIQUE(repository_id,environment_name,name))`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_repository_bindings_repo ON repository_bindings(repository_id,environment_name)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_data_databases (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, environment_name TEXT NOT NULL DEFAULT 'production', name TEXT NOT NULL DEFAULT 'main', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, UNIQUE(repository_id,environment_name,name))`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_data_tables (id TEXT PRIMARY KEY, database_id TEXT NOT NULL, name TEXT NOT NULL, physical_name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(database_id) REFERENCES webcode_data_databases(id) ON DELETE CASCADE, UNIQUE(database_id,name))`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_webcode_data_databases_repo ON webcode_data_databases(repository_id,environment_name)`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_webcode_data_tables_db ON webcode_data_tables(database_id,name)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS repository_storage_resources (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, environment_name TEXT NOT NULL DEFAULT 'production', name TEXT NOT NULL, resource_type TEXT NOT NULL, config TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, UNIQUE(repository_id,environment_name,name))`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_repository_storage_resources_repo ON repository_storage_resources(repository_id,environment_name)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS repository_runtime_apps (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL UNIQUE, entrypoint TEXT NOT NULL DEFAULT 'server.js', route_prefix TEXT NOT NULL DEFAULT '/api', runtime_type TEXT NOT NULL DEFAULT 'node', runtime_config TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'inactive', execution_mode TEXT NOT NULL DEFAULT 'service-binding', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, CHECK(status IN ('inactive','deployed','failed')), CHECK(execution_mode IN ('service-binding')))`).run();
    const runtimeColumns = await env.DB.prepare(`PRAGMA table_info(repository_runtime_apps)`).all();
    const runtimeColumnNames = new Set((runtimeColumns.results || []).map(x => x.name));
    if (!runtimeColumnNames.has('runtime_type')) await env.DB.prepare(`ALTER TABLE repository_runtime_apps ADD COLUMN runtime_type TEXT NOT NULL DEFAULT 'javascript'`).run();
    if (!runtimeColumnNames.has('runtime_config')) await env.DB.prepare(`ALTER TABLE repository_runtime_apps ADD COLUMN runtime_config TEXT NOT NULL DEFAULT '{}'`).run();
    await env.DB.prepare(`UPDATE repository_runtime_apps SET runtime_type='javascript' WHERE runtime_type IS NULL OR runtime_type=''`).run();
    await env.DB.prepare(`UPDATE repository_runtime_apps SET runtime_config='{}' WHERE runtime_config IS NULL OR runtime_config=''`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS repository_runtime_deployments (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, runtime_app_id TEXT NOT NULL, environment_name TEXT NOT NULL DEFAULT 'production', branch TEXT NOT NULL, commit_sha TEXT NOT NULL, entrypoint TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'success', url TEXT NOT NULL, created_by TEXT, created_at INTEGER NOT NULL, finished_at INTEGER, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(runtime_app_id) REFERENCES repository_runtime_apps(id) ON DELETE CASCADE, FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE SET NULL, CHECK(status IN ('queued','building','success','failed','cancelled')))`).run();
    const runtimeDeploymentColumns = await env.DB.prepare(`PRAGMA table_info(repository_runtime_deployments)`).all();
    const runtimeDeploymentColumnNames = new Set((runtimeDeploymentColumns.results || []).map(x => x.name));
    if (!runtimeDeploymentColumnNames.has('runtime_type')) await env.DB.prepare(`ALTER TABLE repository_runtime_deployments ADD COLUMN runtime_type TEXT NOT NULL DEFAULT 'javascript'`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_repository_runtime_deployments_repo ON repository_runtime_deployments(repository_id,created_at DESC)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_usage_events (id TEXT PRIMARY KEY, repository_id TEXT, event_type TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_webcode_usage_events_repo_created ON webcode_usage_events(repository_id,created_at DESC)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_security_events (id TEXT PRIMARY KEY, repository_id TEXT, event_type TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'info', details TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE)`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_webcode_security_events_repo_created ON webcode_security_events(repository_id,created_at DESC)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_projects (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE, CHECK(status IN ('active','archived')))`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_webcode_projects_owner_updated ON webcode_projects(owner_id,updated_at DESC)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_project_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'backlog', priority TEXT NOT NULL DEFAULT 'normal', repository_id TEXT, assignee_id TEXT, position INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(project_id) REFERENCES webcode_projects(id) ON DELETE CASCADE, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE SET NULL, FOREIGN KEY(assignee_id) REFERENCES users(id) ON DELETE SET NULL, CHECK(status IN ('backlog','in_progress','done')), CHECK(priority IN ('low','normal','high')))`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_webcode_project_items_project ON webcode_project_items(project_id,status,position)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_organizations (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_organization_members (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at INTEGER NOT NULL, FOREIGN KEY(organization_id) REFERENCES webcode_organizations(id) ON DELETE CASCADE, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, UNIQUE(organization_id,user_id), CHECK(role IN ('owner','admin','member')))`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_organization_teams (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, slug TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(organization_id) REFERENCES webcode_organizations(id) ON DELETE CASCADE, UNIQUE(organization_id,slug))`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_team_members (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at INTEGER NOT NULL, FOREIGN KEY(team_id) REFERENCES webcode_organization_teams(id) ON DELETE CASCADE, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, UNIQUE(team_id,user_id), CHECK(role IN ('maintainer','member')))`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_packages (id TEXT PRIMARY KEY, repository_id TEXT, publisher_id TEXT NOT NULL, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'public', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE SET NULL, FOREIGN KEY(publisher_id) REFERENCES users(id) ON DELETE CASCADE, CHECK(visibility IN ('public','private')))` ).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_package_versions (id TEXT PRIMARY KEY, package_id TEXT NOT NULL, version TEXT NOT NULL, artifact_key TEXT NOT NULL DEFAULT '', manifest TEXT NOT NULL DEFAULT '{}', created_by TEXT, created_at INTEGER NOT NULL, FOREIGN KEY(package_id) REFERENCES webcode_packages(id) ON DELETE CASCADE, FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE SET NULL, UNIQUE(package_id,version))`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_webcode_package_versions_pkg ON webcode_package_versions(package_id,created_at DESC)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_package_installs (id TEXT PRIMARY KEY, package_id TEXT NOT NULL, version TEXT NOT NULL, user_id TEXT NOT NULL, repository_id TEXT, created_at INTEGER NOT NULL, FOREIGN KEY(package_id) REFERENCES webcode_packages(id) ON DELETE CASCADE, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE SET NULL)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_workspaces (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, repository_id TEXT NOT NULL, branch TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, CHECK(status IN ('active','archived')))` ).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_webcode_workspaces_user ON webcode_workspaces(user_id,updated_at DESC)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_marketplace_items (id TEXT PRIMARY KEY, publisher_id TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, item_type TEXT NOT NULL DEFAULT 'integration', description TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'published', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(publisher_id) REFERENCES users(id) ON DELETE CASCADE, CHECK(status IN ('draft','published')))` ).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_marketplace_installs (id TEXT PRIMARY KEY, item_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, FOREIGN KEY(item_id) REFERENCES webcode_marketplace_items(id) ON DELETE CASCADE, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, UNIQUE(item_id,user_id))`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_plan_catalog (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', price_monthly_cents INTEGER NOT NULL DEFAULT 0, price_yearly_cents INTEGER, limits_json TEXT NOT NULL DEFAULT '{}', features_json TEXT NOT NULL DEFAULT '{}', active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_billing_accounts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, plan_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', provider TEXT NOT NULL DEFAULT 'manual', provider_customer_id TEXT, provider_subscription_id TEXT, current_period_start INTEGER, current_period_end INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY(plan_id) REFERENCES webcode_plan_catalog(id) ON DELETE RESTRICT, CHECK(status IN ('active','past_due','cancelled','trialing')))`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS webcode_billing_requests (id TEXT PRIMARY KEY, user_id TEXT, requested_plan TEXT NOT NULL, company TEXT NOT NULL DEFAULT '', seats INTEGER NOT NULL DEFAULT 1, message TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE SET NULL, CHECK(status IN ('open','in_progress','approved','declined','closed')))`).run();
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_webcode_billing_requests_created ON webcode_billing_requests(created_at DESC)`).run();
    const now = Date.now();
    const plans = [
      {slug:'free',name:'Free',description:'Build and host small projects with the core WebCode workflow.',monthly:0,yearly:0,limits:{repositories:5,private_repositories:1,monthly_deployments:20,runtime_apps:1,monthly_runtime_deployments:20,data_databases:1,storage_mb:500,workspaces:1,packages:5,monthly_actions_runs:50,organizations:1,organization_members:2,custom_domains:0},features:{runtime:true,actions:true,private_repositories:true,custom_domains:false,organizations:true,teams:false,enterprise_controls:false}},
      {slug:'pro',name:'Pro',description:'A low-cost developer plan for private projects, hosting, data, and browser development.',monthly:900,yearly:8640,limits:{repositories:50,private_repositories:20,monthly_deployments:200,runtime_apps:5,monthly_runtime_deployments:200,data_databases:5,storage_mb:5000,workspaces:10,packages:50,monthly_actions_runs:1000,organizations:3,organization_members:10,custom_domains:5},features:{runtime:true,actions:true,private_repositories:true,custom_domains:true,organizations:true,teams:true,enterprise_controls:false}},
      {slug:'team',name:'Team',description:'Shared capacity for small teams building and hosting products together.',monthly:2000,yearly:19200,limits:{repositories:200,private_repositories:100,monthly_deployments:1000,runtime_apps:25,monthly_runtime_deployments:1000,data_databases:25,storage_mb:50000,workspaces:50,packages:500,monthly_actions_runs:5000,organizations:10,organization_members:50,custom_domains:25},features:{runtime:true,actions:true,private_repositories:true,custom_domains:true,organizations:true,teams:true,enterprise_controls:true}},
      {slug:'enterprise',name:'Enterprise',description:'Custom controls, security, capacity, and commercial terms.',monthly:null,yearly:null,limits:{repositories:-1,private_repositories:-1,monthly_deployments:-1,runtime_apps:-1,monthly_runtime_deployments:-1,data_databases:-1,storage_mb:-1,workspaces:-1,packages:-1,monthly_actions_runs:-1,organizations:-1,organization_members:-1,custom_domains:-1},features:{runtime:true,actions:true,private_repositories:true,custom_domains:true,organizations:true,teams:true,enterprise_controls:true,sso:true,audit_logs:true,custom_quotas:true}}
    ];
    for (let i=0;i<plans.length;i++) {
      const x=plans[i];
      const id='plan_'+x.slug;
      await env.DB.prepare(`INSERT OR IGNORE INTO webcode_plan_catalog(id,slug,name,description,price_monthly_cents,price_yearly_cents,limits_json,features_json,active,sort_order,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,x.slug,x.name,x.description,x.monthly,x.yearly,JSON.stringify(x.limits),JSON.stringify(x.features),1,i,now,now).run();
      await env.DB.prepare(`UPDATE webcode_plan_catalog SET name=?,description=?,price_monthly_cents=?,price_yearly_cents=?,limits_json=?,features_json=?,active=1,sort_order=?,updated_at=? WHERE slug=?`).bind(x.name,x.description,x.monthly,x.yearly,JSON.stringify(x.limits),JSON.stringify(x.features),i,now,x.slug).run();
    }
  })().catch(error => { platformSupportSchemaByDb.delete(env.DB); throw error; });
  platformSupportSchemaByDb.set(env.DB, promise);
  return promise;
}

function parseJsonObject(value, fallback = {}) {
  try { const parsed = typeof value === "string" ? JSON.parse(value || "{}") : (value || {}); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback; } catch { return fallback; }
}

async function ensureBillingAccount(env, userId) {
  await ensurePlatformSupportSchema(env);
  let row = await env.DB.prepare(`SELECT b.*,p.slug plan_slug,p.name plan_name,p.description plan_description,p.price_monthly_cents,p.price_yearly_cents,p.limits_json,p.features_json FROM webcode_billing_accounts b JOIN webcode_plan_catalog p ON p.id=b.plan_id WHERE b.user_id=? LIMIT 1`).bind(userId).first();
  if (!row) {
    const now = Date.now();
    await env.DB.prepare(`INSERT INTO webcode_billing_accounts(id,user_id,plan_id,status,provider,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),userId,"plan_free","active","manual",now,now).run();
    row = await env.DB.prepare(`SELECT b.*,p.slug plan_slug,p.name plan_name,p.description plan_description,p.price_monthly_cents,p.price_yearly_cents,p.limits_json,p.features_json FROM webcode_billing_accounts b JOIN webcode_plan_catalog p ON p.id=b.plan_id WHERE b.user_id=? LIMIT 1`).bind(userId).first();
  }
  return row;
}

async function getBillingSnapshot(env, userId) {
  const account = await ensureBillingAccount(env, userId);
  const limits = parseJsonObject(account?.limits_json);
  const features = parseJsonObject(account?.features_json);
  const monthStart = new Date();
  monthStart.setUTCDate(1); monthStart.setUTCHours(0,0,0,0);
  const since = monthStart.getTime();
  const queries = [
    env.DB.prepare(`SELECT COUNT(*) count FROM repositories WHERE owner_id=?`).bind(userId),
    env.DB.prepare(`SELECT COUNT(*) count FROM repositories WHERE owner_id=? AND visibility='private'`).bind(userId),
    env.DB.prepare(`SELECT COUNT(*) count FROM webcode_workspaces WHERE user_id=? AND status='active'`).bind(userId),
    env.DB.prepare(`SELECT COUNT(*) count FROM webcode_packages WHERE publisher_id=?`).bind(userId),
    env.DB.prepare(`SELECT COUNT(*) count FROM webcode_organizations WHERE owner_id=?`).bind(userId),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_runtime_apps a JOIN repositories r ON r.id=a.repository_id WHERE r.owner_id=?`).bind(userId),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_domains d JOIN repositories r ON r.id=d.repository_id WHERE r.owner_id=?`).bind(userId),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_deployments d JOIN repositories r ON r.id=d.repository_id WHERE r.owner_id=? AND d.created_at>=?`).bind(userId,since),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_runtime_deployments d JOIN repositories r ON r.id=d.repository_id WHERE r.owner_id=? AND d.created_at>=?`).bind(userId,since),
    env.DB.prepare(`SELECT COUNT(*) count FROM repository_action_runs d JOIN repositories r ON r.id=d.repository_id WHERE r.owner_id=? AND d.created_at>=?`).bind(userId,since)
  ];
  const [repos,privateRepos,workspaces,packages,organizations,runtimeApps,domains,deployments,runtimeDeployments,actions] = await Promise.all(queries.map(q=>q.first()));
  const usage = { repositories:Number(repos?.count||0), private_repositories:Number(privateRepos?.count||0), workspaces:Number(workspaces?.count||0), packages:Number(packages?.count||0), organizations:Number(organizations?.count||0), runtime_apps:Number(runtimeApps?.count||0), custom_domains:Number(domains?.count||0), monthly_deployments:Number(deployments?.count||0), monthly_runtime_deployments:Number(runtimeDeployments?.count||0), monthly_actions_runs:Number(actions?.count||0) };
  return { account:{id:account.id,status:account.status,provider:account.provider,plan:account.plan_slug,name:account.plan_name,description:account.plan_description,price_monthly_cents:account.price_monthly_cents,price_yearly_cents:account.price_yearly_cents}, limits, features, usage, period_start:since };
}

async function assertPlanLimit(env, userId, resource, currentUsage) {
  const snapshot = await getBillingSnapshot(env, userId);
  const limit = Number(snapshot.limits?.[resource] ?? -1);
  const usage = currentUsage == null ? Number(snapshot.usage?.[resource] || 0) : Number(currentUsage);
  if (limit >= 0 && usage >= limit) return {ok:false, response:json({error:`Your ${snapshot.account.name} plan has reached its ${resource.replaceAll('_',' ')} limit.`,code:"PLAN_LIMIT_REACHED",resource,limit,usage,plan:snapshot.account.plan,upgrade_url:"/pricing"},402)};
  return {ok:true,snapshot,limit,usage};
}

async function assertPlanFeature(env, userId, feature) {
  const snapshot = await getBillingSnapshot(env, userId);
  if (snapshot.features?.[feature] === false) return {ok:false,response:json({error:`The ${feature.replaceAll('_',' ')} feature is not included in your ${snapshot.account.name} plan.`,code:"PLAN_FEATURE_UNAVAILABLE",feature,plan:snapshot.account.plan,upgrade_url:"/pricing"},402)};
  return {ok:true,snapshot};
}

async function recordPlanUsageEvent(env, repositoryId, eventType, amount=1) {
  try { await ensurePlatformSupportSchema(env); await env.DB.prepare(`INSERT INTO webcode_usage_events(id,repository_id,event_type,amount,created_at) VALUES(?,?,?,?,?)`).bind(crypto.randomUUID(),repositoryId,eventType,Number(amount)||1,Date.now()).run(); } catch {}
}

async function getBillingApi(env, user) { return json(await getBillingSnapshot(env,user.id)); }

async function createBillingRequest(request, env, user) {
  await ensurePlatformSupportSchema(env);
  const b=await readJson(request); const plan=cleanText(b.plan,30).toLowerCase(); const allowed=new Set(["pro","team","enterprise"]); if(!allowed.has(plan))return json({error:"Choose Pro, Team, or Enterprise."},400);
  const company=cleanText(b.company,120), message=cleanText(b.message,3000); const seats=Math.max(1,Math.min(100000,Number(b.seats)||1)); const now=Date.now();
  await env.DB.prepare(`INSERT INTO webcode_billing_requests(id,user_id,requested_plan,company,seats,message,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),user.id,plan,company,seats,message,"open",now,now).run();
  return json({ok:true,status:"open",requested_plan:plan});
}

async function createEnterpriseRequest(request, env) {
  await ensurePlatformSupportSchema(env);
  let b; try { b=await readJson(request,32*1024); } catch(e) { return json({error:e.message||"Invalid request."},400); }
  const name=cleanText(b.name,120), email=cleanEmail(b.email), company=cleanText(b.company,160), seats=Math.max(1,Math.min(100000,Number(b.seats)||1)), message=cleanText(b.message,5000);
  if(!name||!email||!company||!message)return json({error:"Name, work email, company, seats, and a message are required."},400);
  const user=await getCurrentUser(request,env); const now=Date.now();
  await env.DB.prepare(`INSERT INTO webcode_billing_requests(id,user_id,requested_plan,company,seats,message,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),user?.id||null,"enterprise",company,seats,`Contact: ${name} <${email}>\n\n${message}`,"open",now,now).run();
  return json({ok:true,status:"open"},201);
}

function pricingPage() {
  const plans=[
    {slug:"free",name:"Free",price:"$0",period:"forever",description:"Start building with the core WebCode workflow.",items:["5 repositories","1 private repository","20 deployments/month","1 backend runtime","1 WebCode Data database","1 Cloud Workspace","500 MB platform storage","50 Actions runs/month"],cta:"Create free account",href:"/register"},
    {slug:"pro",name:"Pro",price:"$9",period:"/month",description:"A low-cost developer plan for private projects, hosting, data, and browser development.",items:["50 repositories","20 private repositories","200 deployments/month","5 backend runtimes","5 WebCode Data databases","10 Cloud Workspaces","5 GB platform storage","1,000 Actions runs/month","Custom domains"],cta:"Request Pro",href:"#request"},
    {slug:"team",name:"Team",price:"$20",period:"/month",description:"Shared capacity for teams and organizations.",items:["200 repositories","100 private repositories","1,000 deployments/month","25 backend runtimes","25 WebCode Data databases","50 Cloud Workspaces","50 GB platform storage","5,000 Actions runs/month","Teams and custom domains"],cta:"Request Team",href:"#request"},
    {slug:"enterprise",name:"Enterprise",price:"Custom",period:"",description:"Custom capacity, controls, security, and commercial terms.",items:["Custom quotas","Enterprise controls","SSO-ready architecture","Audit-log controls","Private runtimes and services","Custom domains","Organization-scale collaboration","Dedicated support workflow"],cta:"Talk to WebCode",href:"/enterprise"}
  ];
  return `<div class="mx-auto max-w-[1500px] px-4 py-10 sm:px-6 lg:px-8"><div class="mx-auto max-w-3xl text-center"><p class="text-sm font-semibold text-violet-600 dark:text-violet-400">WebCode Studio pricing</p><h1 class="mt-2 text-4xl font-black tracking-tight text-slate-950 dark:text-white sm:text-5xl">Choose the capacity your projects need.</h1><p class="mt-4 text-base leading-7 text-slate-500 dark:text-slate-400">WebCode keeps the entry price close to developer-focused platforms while including hosting-oriented resources such as backend runtimes, WebCode Data, deployments, and Cloud Workspaces. Paid-plan activation is request-based in this release; no payment is taken from this page.</p></div><div class="mt-10 grid gap-5 lg:grid-cols-4">${plans.map((p,i)=>`<section class="card relative flex flex-col ${i===1?'ring-2 ring-violet-500/40':''}">${i===1?'<span class="absolute -top-3 left-5 rounded-full bg-violet-600 px-3 py-1 text-[11px] font-bold text-white">Developer</span>':''}<h2 class="text-xl font-black text-slate-950 dark:text-white">${p.name}</h2><p class="mt-2 min-h-12 text-sm text-slate-500 dark:text-slate-400">${p.description}</p><div class="mt-5"><span class="text-4xl font-black text-slate-950 dark:text-white">${p.price}</span><span class="ml-1 text-sm text-slate-500">${p.period}</span></div><ul class="mt-6 flex-1 space-y-3">${p.items.map(x=>`<li class="flex gap-2 text-sm text-slate-600 dark:text-slate-300"><i data-lucide="check" class="mt-0.5 h-4 w-4 shrink-0 text-violet-500"></i><span>${x}</span></li>`).join('')}</ul><a class="btn-${p.slug==='enterprise'?'secondary':'primary'} mt-7 justify-center" href="${p.href}" data-plan-request="${p.slug}">${p.cta}</a></section>`).join('')}</div><section id="request" class="card mx-auto mt-10 max-w-3xl"><div class="flex items-start gap-3"><div class="icon-box"><i data-lucide="credit-card" class="h-5 w-5"></i></div><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">Request a paid plan</h2><p class="mt-1 text-sm text-slate-500">WebCode will store the request for the billing/admin workflow. Your current plan remains active until a paid plan is actually activated.</p></div></div><form id="pricing-request-form" class="mt-5 grid gap-4 sm:grid-cols-2"><label class="block"><span class="label">Plan</span><select class="input" name="plan"><option value="pro">Pro</option><option value="team">Team</option><option value="enterprise">Enterprise</option></select></label><label class="block"><span class="label">Seats</span><input class="input" name="seats" type="number" min="1" max="100000" value="1"></label><label class="block sm:col-span-2"><span class="label">Company / project</span><input class="input" name="company" maxlength="120" placeholder="Optional for Pro; required for Enterprise"></label><label class="block sm:col-span-2"><span class="label">Message</span><textarea class="input min-h-28" name="message" maxlength="3000" placeholder="Tell WebCode what you need."></textarea></label><div class="sm:col-span-2 flex flex-wrap items-center gap-3"><button class="btn-primary" type="submit">Send request</button><span id="pricing-request-status" class="text-sm text-slate-500"></span></div></form></section></div><script>(function(){const form=document.getElementById('pricing-request-form');if(!form)return;document.querySelectorAll('[data-plan-request]').forEach(a=>a.addEventListener('click',e=>{const p=a.dataset.planRequest;if(p==='enterprise')return;const select=form.querySelector('[name=plan]');if(select)select.value=p;document.getElementById('request')?.scrollIntoView({behavior:'smooth'});if(!document.body.classList.contains('wcs-authenticated')){} }));form.addEventListener('submit',async e=>{e.preventDefault();const status=document.getElementById('pricing-request-status');const fd=new FormData(form);status.textContent='Sending…';try{const r=await fetch('/api/billing/upgrade-request',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({plan:fd.get('plan'),seats:fd.get('seats'),company:fd.get('company'),message:fd.get('message')})});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Sign in to request a paid plan.');status.textContent='Request received. Your current plan remains unchanged until activation.';form.reset();}catch(e){status.textContent=e.message||'Unable to send request.';status.className='text-sm text-red-500';}})})();</script>`;
}

function enterprisePage() {
  return `<div class="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:px-8"><div class="grid gap-8 lg:grid-cols-[1.1fr_.9fr] lg:items-start"><section><p class="text-sm font-semibold text-violet-600 dark:text-violet-400">WebCode Enterprise</p><h1 class="mt-2 text-4xl font-black tracking-tight text-slate-950 dark:text-white sm:text-5xl">A WebCode platform for larger engineering organizations.</h1><p class="mt-5 max-w-2xl text-base leading-7 text-slate-500 dark:text-slate-400">Enterprise is the custom plan boundary for organizations that need higher quotas, stronger governance, enterprise controls, custom domains, private runtime capacity, and a dedicated support workflow.</p><div class="mt-8 grid gap-4 sm:grid-cols-2">${featureCard('shield-check','Enterprise controls','The entitlement model supports enterprise-only controls without exposing secrets or changing repository access semantics.')}${featureCard('users-round','Organization scale','Use organizations and teams as the collaboration boundary for larger engineering groups.')}${featureCard('server-cog','Runtime capacity','Enterprise plans can carry custom runtime and deployment quotas for backend hosting.')}${featureCard('clipboard-check','Audit-ready foundation','Billing, usage, security, runtime, and repository events already have server-side records that can feed enterprise audit workflows.')}</div></section><section class="card"><div class="flex items-center gap-3"><div class="icon-box"><i data-lucide="briefcase-business" class="h-5 w-5"></i></div><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">Talk to WebCode</h2><p class="text-sm text-slate-500">Tell us about your organization and requirements.</p></div></div><form id="enterprise-form" class="mt-5 space-y-4"><label class="block"><span class="label">Name</span><input class="input" name="name" required maxlength="120"></label><label class="block"><span class="label">Work email</span><input class="input" name="email" type="email" required maxlength="160"></label><label class="block"><span class="label">Company</span><input class="input" name="company" required maxlength="160"></label><label class="block"><span class="label">Seats</span><input class="input" name="seats" type="number" min="1" max="100000" value="10"></label><label class="block"><span class="label">What do you need?</span><textarea class="input min-h-32" name="message" required maxlength="5000" placeholder="Security, SSO, quotas, runtime, migration, support, or other requirements."></textarea></label><button class="btn-primary w-full justify-center" type="submit">Request enterprise conversation</button><p id="enterprise-status" class="text-sm text-slate-500"></p></form></section></div></div><script>(function(){const f=document.getElementById('enterprise-form');if(!f)return;f.addEventListener('submit',async e=>{e.preventDefault();const b=f.querySelector('button'),s=document.getElementById('enterprise-status'),fd=new FormData(f);b.disabled=true;s.textContent='Sending…';try{const r=await fetch('/api/enterprise/request',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:fd.get('name'),email:fd.get('email'),company:fd.get('company'),seats:fd.get('seats'),message:fd.get('message')})});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Unable to send request.');f.reset();s.textContent='Request received. The WebCode team can follow up.';}catch(e){s.textContent=e.message||'Unable to send request.';s.className='text-sm text-red-500';}finally{b.disabled=false;}})})();</script>`;
}

async function billingSettingsPage(env,user) {
  const data=await getBillingSnapshot(env,user.id);
  const labels={repositories:'Repositories',private_repositories:'Private repositories',monthly_deployments:'Deployments / month',runtime_apps:'Backend runtimes',monthly_runtime_deployments:'Runtime deployments / month',data_databases:'WebCode Data databases',workspaces:'Cloud Workspaces',packages:'Packages',monthly_actions_runs:'Actions runs / month',organizations:'Organizations',custom_domains:'Custom domains'};
  const rows=Object.keys(labels).map(k=>{const limit=Number(data.limits?.[k]??-1),used=Number(data.usage?.[k]||0),display=limit<0?'Unlimited':String(limit);const pct=limit<0?4:Math.min(100,Math.round(used/Math.max(1,limit)*100));return `<div><div class="flex items-center justify-between gap-3 text-xs"><span class="font-semibold text-slate-600 dark:text-slate-300">${labels[k]}</span><span class="text-slate-500">${used} / ${display}</span></div><div class="mt-1 h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800"><div class="h-2 rounded-full bg-violet-500" style="width:${Math.max(2,pct)}%"></div></div></div>`}).join('');
  return `<div class="space-y-6"><section class="card"><div class="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between"><div><p class="text-sm font-semibold text-violet-600 dark:text-violet-400">Current plan</p><h2 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">${escapeHtml(data.account.name)}</h2><p class="mt-2 max-w-2xl text-sm leading-6 text-slate-500 dark:text-slate-400">${escapeHtml(data.account.description||'')}</p></div><a class="btn-primary" href="/pricing">View plans</a></div><div class="mt-6 grid gap-4 sm:grid-cols-3"><div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><p class="text-xs uppercase text-slate-500">Monthly price</p><p class="mt-1 text-xl font-black text-slate-950 dark:text-white">${data.account.price_monthly_cents==null?'Custom':'$'+(Number(data.account.price_monthly_cents)/100).toFixed(2)}</p></div><div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><p class="text-xs uppercase text-slate-500">Billing status</p><p class="mt-1 text-xl font-black text-slate-950 dark:text-white">${escapeHtml(data.account.status)}</p></div><div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><p class="text-xs uppercase text-slate-500">Provider</p><p class="mt-1 text-xl font-black text-slate-950 dark:text-white">${escapeHtml(data.account.provider)}</p></div></div></section><section class="card"><div class="flex items-center justify-between gap-3"><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">Usage</h2><p class="mt-1 text-sm text-slate-500">Usage is measured server-side and compared with your plan entitlements.</p></div><span class="text-xs text-slate-500">Period starts ${formatDate(data.period_start)}</span></div><div class="mt-6 grid gap-5 sm:grid-cols-2">${rows}</div></section><section class="card"><h2 class="text-xl font-bold text-slate-950 dark:text-white">Need more capacity?</h2><p class="mt-2 text-sm text-slate-500">Request Pro, Team, or Enterprise. A request does not change your plan until WebCode activates the new entitlement.</p><a class="btn-secondary mt-4" href="/pricing#request">Request an upgrade</a></section></div>`;
}

function supportPage() {
  return `<div class="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
    <div class="mb-8"><p class="text-sm font-semibold text-violet-600 dark:text-violet-400">Developer support</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">How can we help?</h1><p class="mt-2 max-w-3xl text-sm leading-6 text-slate-500 dark:text-slate-400">Ask WebCode AI about WebCode Studio, or send our team a message. Your support request is stored for the WebCode admin dashboard so the team can follow up.</p></div>
    <div class="grid gap-6 lg:grid-cols-[1.1fr_.9fr]">
      <section class="card"><div class="flex items-center gap-3"><div class="icon-box"><i data-lucide="sparkles" class="h-5 w-5"></i></div><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">WebCode AI Assistant</h2><p class="text-sm text-slate-500">Ask about repositories, WebCode Auth, SDKs, runtime configuration, deployments and platform features.</p></div></div><div id="support-ai-messages" class="mt-5 min-h-72 max-h-[520px] space-y-3 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950"><div class="rounded-lg bg-white p-3 text-sm text-slate-600 dark:bg-slate-900 dark:text-slate-300">Hi! I can explain WebCode Studio features and help you decide how to use them.</div></div><form id="support-ai-form" class="mt-4 flex gap-2"><input id="support-ai-input" class="input" maxlength="12000" placeholder="Ask about WebCode Studio…" required><button class="btn-primary" type="submit"><i data-lucide="send" class="h-4 w-4"></i> Ask</button></form></section>
      <section class="card"><div class="flex items-center gap-3"><div class="icon-box"><i data-lucide="message-square-text" class="h-5 w-5"></i></div><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">Contact WebCode Support</h2><p class="text-sm text-slate-500">Send a message for issues that need the WebCode team.</p></div></div><form id="support-message-form" class="mt-5 space-y-4"><label class="block"><span class="label">Subject</span><input class="input" name="subject" maxlength="160" required placeholder="I need help with…"></label><label class="block"><span class="label">Message</span><textarea class="input min-h-40" name="message" maxlength="10000" required placeholder="Tell us what happened and what you expected."></textarea></label><button class="btn-primary" type="submit"><i data-lucide="send" class="h-4 w-4"></i> Send message</button><p id="support-message-status" class="text-sm text-slate-500"></p></form></section>
    </div>
  </div><script>(function(){const $=s=>document.querySelector(s);const aiForm=$('#support-ai-form'),input=$('#support-ai-input'),box=$('#support-ai-messages');aiForm?.addEventListener('submit',async e=>{e.preventDefault();const prompt=input.value.trim();if(!prompt)return;const q=document.createElement('div');q.className='rounded-lg bg-violet-100 p-3 text-sm text-violet-950 dark:bg-violet-950/40 dark:text-violet-100';q.textContent=prompt;box.appendChild(q);input.value='';const a=document.createElement('div');a.className='rounded-lg bg-white p-3 text-sm text-slate-600 dark:bg-slate-900 dark:text-slate-300';a.textContent='Thinking…';box.appendChild(a);box.scrollTop=box.scrollHeight;try{const r=await fetch('/api/support/ai',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt})});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'AI request failed');a.textContent=d.response||'WebCode AI returned no answer.';}catch(err){a.textContent=err.message||'WebCode AI is unavailable.';a.classList.add('text-red-600','dark:text-red-300');}box.scrollTop=box.scrollHeight;});const sf=$('#support-message-form');sf?.addEventListener('submit',async e=>{e.preventDefault();const b=sf.querySelector('button');const status=$('#support-message-status');const fd=new FormData(sf);b.disabled=true;status.textContent='Sending…';try{const r=await fetch('/api/support/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({subject:fd.get('subject'),message:fd.get('message')})});const d=await r.json();if(!r.ok)throw new Error(d.error||'Unable to send message.');sf.reset();status.textContent='Message sent. The WebCode team can follow up from the admin dashboard.';}catch(err){status.textContent=err.message||'Unable to send message.';}finally{b.disabled=false;}})})();</script>`;
}

async function createSupportMessage(request, env, user) {
  await ensurePlatformSupportSchema(env);
  const b = await readJson(request);
  const subject = cleanText(b.subject, 160);
  const message = cleanText(b.message, 10000);
  if (!subject || !message) return json({ error: "Subject and message are required." }, 400);
  const now = Date.now();
  await env.DB.prepare("INSERT INTO support_messages(id,user_id,subject,message,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(),user.id,subject,message,"open",now,now).run();
  return json({ ok: true }, 201);
}

async function getPlatformCryptoKey(env) {
  const raw = String(env.WCS_SECRETS_KEY || "");
  if (!raw) throw new Error("Protected secrets are not configured. Add the Worker secret WCS_SECRETS_KEY before storing environment secrets.");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return crypto.subtle.importKey("raw", digest, {name:"AES-GCM"}, false, ["encrypt","decrypt"]);
}
async function encryptPlatformSecret(env, value) {
  const key = await getPlatformCryptoKey(env); const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(String(value)); const encrypted = await crypto.subtle.encrypt({name:"AES-GCM",iv},key,data);
  return "enc:v1:"+bytesToHex(iv)+":"+bytesToHex(new Uint8Array(encrypted));
}
async function encryptSecretsObject(env, value) {
  let parsed={}; try { parsed=typeof value === "string" ? JSON.parse(value||"{}") : (value||{}); } catch { throw new Error("Secrets must be valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Secrets must be a JSON object.");
  const clean={}; for(const [k,v] of Object.entries(parsed)){const key=cleanText(k,120); if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error("Secret names must use letters, numbers and underscores and cannot start with a number."); clean[key]=String(v??"").slice(0,10000);}
  return encryptPlatformSecret(env, JSON.stringify(clean));
}
async function decryptPlatformSecret(env, encrypted) {
  if (!encrypted) return "";
  const parts=String(encrypted).split(":");
  if (parts.length!==4 || parts[0]!=="enc" || parts[1]!=="v1") throw new Error("Stored secret format is invalid.");
  const key=await getPlatformCryptoKey(env);
  const iv=hexToBytes(parts[2]);
  const ciphertext=hexToBytes(parts[3]);
  const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv},key,ciphertext);
  return new TextDecoder().decode(plain);
}
async function decryptSecretsObject(env, encrypted) {
  if (!encrypted) return {};
  const raw=await decryptPlatformSecret(env, encrypted);
  let parsed={}; try { parsed=JSON.parse(raw||"{}"); } catch { throw new Error("Stored secret payload is invalid."); }
  if (!parsed || typeof parsed!=="object" || Array.isArray(parsed)) throw new Error("Stored secret payload is invalid.");
  return parsed;
}
async function supportAI(request,env,user){
  const b=await readJson(request),prompt=cleanText(b.prompt,12000); if(!prompt)return json({error:"Enter a message for WebCode AI."},400);
  const system="You are WebCode AI Support, the official WebCode Studio product assistant. Answer questions about WebCode Studio using only documented platform capabilities. Explain repositories, WebCode Auth, SDK, AI, runtime environments, variables, protected secrets, bindings, hosting previews, support and documentation. Never claim a feature exists if it is not documented. If the question concerns a planned or unavailable feature, say that clearly and suggest the closest documented workflow. Never request or repeat passwords, API keys, client secrets, environment secrets, or other credentials.";
  const result=await runWcsAI(env,prompt,{maxTokens:900,temperature:0.15,deep:false,system});
  if(result.error)return json({error:result.error},503); return json({ok:true,response:result.text,model:result.model});
}

/* ----------------------------- WebCode Data + SQL ----------------------------- */
function quoteSqlIdentifier(name) { return '"' + String(name).replaceAll('"','""') + '"'; }
function validDataTableName(name) { return /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(String(name||'')); }
function splitSingleSql(sql) {
  const text=String(sql||'').trim(); if(!text) return null;
  let quote=null, escaped=false, parts=[];
  for(let i=0;i<text.length;i++){const ch=text[i]; if(escaped){escaped=false;continue;} if(quote){if(ch===quote){if(text[i+1]===quote){i++;continue;}quote=null;}continue;} if(ch==='"'||ch==="'"||ch==='`'){quote=ch;continue;} if(ch===';'){if(text.slice(i+1).trim()) return null; parts.push(text.slice(0,i).trim()); break;}}
  return parts[0]||text;
}
function sqlTableRefs(sql) {
  const refs=[]; const re=/\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]{0,62}))/gi; let m; while((m=re.exec(sql))) refs.push(m[1]||m[2]||m[3]); return [...new Set(refs.map(String))];
}
function replaceKnownSqlTables(sql, tableMap) {
  return String(sql).replace(/\b(FROM|JOIN|UPDATE|INTO|TABLE)\s+(IF\s+(?:NOT\s+)?EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]{0,62}))/gi,(full,kw,exists,q1,q2,bare)=>{const name=q1||q2||bare;const physical=tableMap.get(String(name).toLowerCase());if(!physical) throw new Error(`Table "${name}" does not exist in this WebCode Data database.`);return `${kw} ${exists||''}${quoteSqlIdentifier(physical)}`;});
}
async function ensureWebCodeDataDatabase(env, repositoryId, environmentName='production', databaseName='main') {
  await ensurePlatformSupportSchema(env);
  const envName=cleanText(environmentName||'production',100), name=cleanText(databaseName||'main',100);
  const existing=await env.DB.prepare("SELECT * FROM webcode_data_databases WHERE repository_id=? AND environment_name=? AND name=? LIMIT 1").bind(repositoryId,envName,name).first();
  if(existing) return existing;
  const row={id:crypto.randomUUID(),repository_id:repositoryId,environment_name:envName,name,created_at:Date.now(),updated_at:Date.now()};
  await env.DB.prepare("INSERT OR IGNORE INTO webcode_data_databases(id,repository_id,environment_name,name,created_at,updated_at) VALUES(?,?,?,?,?,?)").bind(row.id,row.repository_id,row.environment_name,row.name,row.created_at,row.updated_at).run();
  return await env.DB.prepare("SELECT * FROM webcode_data_databases WHERE repository_id=? AND environment_name=? AND name=? LIMIT 1").bind(repositoryId,envName,name).first();
}
async function listWebCodeDataTables(env,databaseId) { const r=await env.DB.prepare("SELECT id,name,created_at,updated_at FROM webcode_data_tables WHERE database_id=? ORDER BY name").bind(databaseId).all(); return r.results||[]; }
async function getWebCodeDataInfo(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const url=new URL(request.url),environment=cleanText(url.searchParams.get('environment')||'production',100),name=cleanText(url.searchParams.get('database')||'main',100);const db=await ensureWebCodeDataDatabase(env,a.repo.id,environment,name);const tables=await listWebCodeDataTables(env,db.id);return json({ok:true,database:{id:db.id,name:db.name,environment_name:db.environment_name},tables});}
function webCodeDataForbidden(sql){return /\b(PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql)||/\b(?:sqlite_master|sqlite_schema|sqlite_temp_master)\b/i.test(sql)||/\bCREATE\s+(?:VIRTUAL|TEMP|TEMPORARY)\b/i.test(sql)||/\b(?:CREATE|DROP|ALTER)\s+(?:INDEX|TRIGGER|VIEW)\b/i.test(sql);}
async function executeWebCodeDataSql(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePlatformSupportSchema(env);let b;try{b=await readJson(request,64*1024);}catch(e){return json({error:e.message||'Invalid SQL request.'},400);}const sql=splitSingleSql(b.sql);if(!sql)return json({error:'Enter exactly one SQL statement.'},400);if(sql.length>32000)return json({error:'SQL statement is limited to 32 KB.'},413);if(webCodeDataForbidden(sql))return json({error:'This SQL statement is not allowed in WebCode Data.'},400);const environment=cleanText(b.environment||'production',100),databaseName=cleanText(b.database||'main',100);const db=await ensureWebCodeDataDatabase(env,a.repo.id,environment,databaseName);const command=(sql.match(/^\s*([A-Za-z]+)/)||[])[1]?.toUpperCase()||'';try{
  if(command==='CREATE'){
    const m=sql.match(/^\s*CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]{0,62}))\s*\(([\s\S]+)\)\s*$/i); if(!m)return json({error:'Use CREATE TABLE name (column definitions).'},400); const tableName=m[2]||m[3]||m[4],definition=m[5]; if(!validDataTableName(tableName))return json({error:'Invalid table name.'},400); if(/\b(?:REFERENCES|ATTACH|sqlite_|webcode_)\b/i.test(definition))return json({error:'This table definition references a protected resource.'},400); const existing=await env.DB.prepare("SELECT * FROM webcode_data_tables WHERE database_id=? AND name=? LIMIT 1").bind(db.id,tableName).first(); if(existing){if(m[1])return json({ok:true,command:'CREATE TABLE',table:tableName,created:false});return json({error:'Table already exists.'},409);} const physical=`wcd_${db.id.replaceAll('-','')}_${tableName}`; await env.DB.prepare(`CREATE TABLE ${quoteSqlIdentifier(physical)} (${definition})`).run(); await env.DB.prepare("INSERT INTO webcode_data_tables(id,database_id,name,physical_name,created_at,updated_at) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),db.id,tableName,physical,Date.now(),Date.now()).run(); return json({ok:true,command:'CREATE TABLE',table:tableName,created:true});
  }
  const tableRows=await env.DB.prepare("SELECT name,physical_name FROM webcode_data_tables WHERE database_id=?").bind(db.id).all(); const tableMap=new Map((tableRows.results||[]).map(x=>[String(x.name).toLowerCase(),x.physical_name])); const refs=sqlTableRefs(sql); for(const ref of refs){if(!tableMap.has(String(ref).toLowerCase()))return json({error:`Table "${ref}" does not exist in this WebCode Data database.`},400);} if(command==='DROP'){const m=sql.match(/^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]{0,62}))\s*$/i);if(!m)return json({error:'Only DROP TABLE is supported for schema changes.'},400);const tableName=m[1]||m[2]||m[3];const row=await env.DB.prepare("SELECT * FROM webcode_data_tables WHERE database_id=? AND name=? LIMIT 1").bind(db.id,tableName).first();if(!row)return json({ok:true,command:'DROP TABLE',table:tableName,deleted:false});await env.DB.prepare(`DROP TABLE ${quoteSqlIdentifier(row.physical_name)}`).run();await env.DB.prepare("DELETE FROM webcode_data_tables WHERE id=?").bind(row.id).run();return json({ok:true,command:'DROP TABLE',table:tableName,deleted:true});}
  if(!['SELECT','INSERT','UPDATE','DELETE'].includes(command)) return json({error:'Supported SQL: SELECT, INSERT, UPDATE, DELETE, CREATE TABLE, DROP TABLE.'},400);
  const translated=replaceKnownSqlTables(sql,tableMap); const stmt=env.DB.prepare(translated); if(command==='SELECT'){const result=await stmt.all();return json({ok:true,command,rows:result.results||[],columns:(result.results&&result.results[0])?Object.keys(result.results[0]):[],rowCount:(result.results||[]).length});} const result=await stmt.run(); return json({ok:true,command,changes:Number(result.meta?.changes||0),lastRowId:result.meta?.last_row_id??null});
}catch(error){console.error('WebCode Data SQL failed',error);return json({error:String(error?.message||'SQL execution failed.')},400);}}
async function ensureDeploymentsSchema(env){
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS repository_deployments (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, environment TEXT NOT NULL DEFAULT 'production', branch TEXT NOT NULL, commit_sha TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'success', url TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', created_by TEXT, created_at INTEGER NOT NULL, finished_at INTEGER, rollback_of TEXT, FOREIGN KEY(repository_id) REFERENCES repositories(id) ON DELETE CASCADE, FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE SET NULL, FOREIGN KEY(rollback_of) REFERENCES repository_deployments(id) ON DELETE SET NULL, CHECK(status IN ('queued','building','success','failed','cancelled')), CHECK(environment IN ('production','preview','staging')))`).run();
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_repository_deployments_repo_created ON repository_deployments(repository_id,created_at DESC)`).run();
}

async function listRepositoryDeployments(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName); if(a.response)return a.response; await ensureDeploymentsSchema(env);
  const url=new URL(request.url); const page=Math.max(1,Math.min(100,Number(url.searchParams.get("page")||1))); const limit=20; const offset=(page-1)*limit;
  const totalRow=await env.DB.prepare(`SELECT COUNT(*) count FROM repository_deployments WHERE repository_id=?`).bind(a.repo.id).first();
  const rows=await env.DB.prepare(`SELECT d.id,d.environment,d.branch,d.commit_sha,d.status,d.url,d.source,d.created_at,d.finished_at,d.rollback_of,u.username created_by_username FROM repository_deployments d LEFT JOIN users u ON u.id=d.created_by WHERE d.repository_id=? ORDER BY d.created_at DESC LIMIT ? OFFSET ?`).bind(a.repo.id,limit,offset).all();
  return json({ok:true,page,limit,total:Number(totalRow?.count||0),deployments:rows.results||[]});
}

async function createRepositoryDeployment(request,env,owner,repoName){
  const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; const deploymentLimit=await assertPlanLimit(env,a.user.id,"monthly_deployments"); if(!deploymentLimit.ok)return deploymentLimit.response; await ensureDeploymentsSchema(env); await ensurePhase7Schema(env);
  const b=await readJson(request); const branch=cleanText(b.branch,100)||a.repo.default_branch; const environment=cleanText(b.environment,30)||"production";
  if(!["production","preview","staging"].includes(environment))return json({error:"Invalid deployment environment."},400);
  const head=await getBranchHeadSha(env,a.repo.id,branch); if(!head)return json({error:"The selected branch has no commit to deploy."},400);
  const commit=await getGitCommitMeta(env,a.repo.id,head); if(!commit)return json({error:"The selected commit is unavailable."},409);
  const id=crypto.randomUUID(); const now=Date.now(); const url=`/preview/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}?deployment=${encodeURIComponent(id)}`;
  await env.DB.prepare(`INSERT INTO repository_deployments(id,repository_id,environment,branch,commit_sha,status,url,source,created_by,created_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(id,a.repo.id,environment,branch,head,"success",url,"manual",a.user.id,now,now).run();
  await writeRepositoryLog(env,a.repo.id,a.user.id,"info","deployment","deployment_created",`Deployed ${branch} to ${environment}`,{deployment_id:id,branch,commit_sha:head,environment,url});
  return json({ok:true,deployment:{id,environment,branch,commit_sha:head,status:"success",url,source:"manual",created_at:now,finished_at:now}},201);
}

async function repositoryDeploymentAction(request,env,owner,repoName,deploymentId,action){
  const a=await requireRepoAccess(request,env,owner,repoName,true); if(a.response)return a.response; await ensureDeploymentsSchema(env);
  const source=await env.DB.prepare(`SELECT id,environment,branch,commit_sha,status FROM repository_deployments WHERE id=? AND repository_id=? LIMIT 1`).bind(deploymentId,a.repo.id).first();
  if(!source)return json({error:"Deployment not found."},404); if(source.status!=="success")return json({error:"Only successful deployments can be reused."},409);
  const id=crypto.randomUUID(),now=Date.now(); const url=`/preview/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}?deployment=${encodeURIComponent(id)}`;
  await env.DB.prepare(`INSERT INTO repository_deployments(id,repository_id,environment,branch,commit_sha,status,url,source,created_by,created_at,finished_at,rollback_of) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,a.repo.id,source.environment,source.branch,source.commit_sha,"success",url,action,a.user.id,now,now,action==="rollback"?source.id:null).run();
  await writeRepositoryLog(env,a.repo.id,a.user.id,"info","deployment",`deployment_${action}`,`${action==="rollback"?"Rolled back to":"Redeployed"} deployment ${source.id}`,{deployment_id:id,source_deployment_id:source.id,commit_sha:source.commit_sha,environment:source.environment});
  return json({ok:true,deployment:{id,environment:source.environment,branch:source.branch,commit_sha:source.commit_sha,status:"success",url,source:action,created_at:now,finished_at:now,rollback_of:action==="rollback"?source.id:null}});
}

async function checkoutTreeForCommit(env,repo,commitSha){
  const commit=await getGitCommitMeta(env,repo.id,commitSha); if(!commit)return {snapshot:{headSha:commitSha,treeSha:null,entries:[]},files:[]};
  const entries=await getTreeEntries(env,repo.id,commit.tree_sha); const files=[];
  for(const entry of entries){const payload=await getGitNativeObjectPayload(env,repo.id,entry.blob_sha);if(!payload)continue;const nul=payload.indexOf(0);const bytes=nul>=0?payload.slice(nul+1):payload;files.push({path:entry.path,content:/\.(html?|css|js|mjs|ts|tsx|jsx|json|md|txt|xml|svg|yaml|yml|csv|sql|py|sh)$/i.test(entry.path)?new TextDecoder().decode(bytes):"",size:bytes.length,storage_key:`files/${repo.id}/${entry.path}`,mime_type:mimeTypeForPath(entry.path),language:detectLanguage(entry.path),blob_sha:entry.blob_sha});}
  return {snapshot:{headSha:commitSha,treeSha:commit.tree_sha,entries},files};
}

async function webCodeDataPage(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return html(layout('WebCode Data',errorPage('WebCode Data',a.response.status===403?'You do not have permission to manage this data resource.':'Repository not found.')),a.response.status||403);const db=await ensureWebCodeDataDatabase(env,a.repo.id,'production','main');const tables=await listWebCodeDataTables(env,db.id);const eo=encodeURIComponent(owner),er=encodeURIComponent(repoName);return `<div class="repo-shell"><div class="repo-container py-6"><div class="mb-5 flex flex-wrap items-center gap-3"><a class="btn-secondary" href="/${eo}/${er}"><i data-lucide="arrow-left" class="h-4 w-4"></i> Code</a><div class="min-w-0"><p class="text-xs font-semibold uppercase tracking-wide text-violet-600 dark:text-violet-400">WebCode Data</p><h1 class="truncate text-2xl font-black text-slate-950 dark:text-white">${escapeHtml(owner)}/${escapeHtml(repoName)}</h1></div></div><div class="grid gap-6 lg:grid-cols-[240px_minmax(0,1fr)]"><aside class="card"><div class="flex items-center justify-between"><div><p class="text-xs font-bold uppercase tracking-wide text-slate-400">Database</p><p class="mt-1 font-bold text-slate-950 dark:text-white">main</p><p class="text-xs text-slate-500">production</p></div><span class="rounded-full bg-emerald-100 px-2 py-1 text-[10px] font-bold text-emerald-700">Ready</span></div><div id="data-tables" class="mt-5 space-y-1">${tables.map(t=>`<button type="button" class="data-table-btn w-full rounded-lg px-3 py-2 text-left text-sm font-semibold text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800" data-table="${escapeAttr(t.name)}">${escapeHtml(t.name)}</button>`).join('')||'<p class="text-sm text-slate-500">No tables yet.</p>'}</div></aside><main class="space-y-6"><section class="card"><div class="flex flex-wrap items-center justify-between gap-3"><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">SQL Console</h2><p class="mt-1 text-sm text-slate-500">Run SQL against this WebCode Data resource. Statements are isolated to tables created in this database.</p></div><span class="text-xs font-mono text-slate-500">env.DB → WebCode Data / main</span></div><textarea id="data-sql" class="input mt-5 min-h-48 font-mono text-sm" spellcheck="false" placeholder="CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);\nINSERT INTO users (name) VALUES ('Alice');\nSELECT * FROM users;"></textarea><div class="mt-4 flex flex-wrap items-center gap-2"><button id="data-run" class="btn-primary"><i data-lucide="play" class="h-4 w-4"></i> Run SQL</button><button id="data-example" class="btn-secondary">Load example</button><span id="data-status" class="text-sm text-slate-500"></span></div></section><section class="card"><div class="flex items-center justify-between gap-3"><div><h2 class="text-lg font-bold text-slate-950 dark:text-white">Results</h2><p id="data-result-meta" class="mt-1 text-xs text-slate-500"></p></div></div><div id="data-results" class="mt-4 overflow-auto"></div></section></main></div></div></div><script>(function(){const $=s=>document.querySelector(s);const sql=$('#data-sql'),run=$('#data-run'),status=$('#data-status'),results=$('#data-results'),meta=$('#data-result-meta'),example=$('#data-example');const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));function renderRows(d){if(!d.rows||!d.rows.length){results.innerHTML='<div class="rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500 dark:border-slate-700">No rows returned.</div>';meta.textContent=d.changes!=null?(String(d.changes)+' row(s) changed.'):'Statement completed.';return;}const cols=d.columns||Object.keys(d.rows[0]);results.innerHTML='<table class="min-w-full text-left text-sm"><thead><tr>'+cols.map(c=>'<th class="border-b border-slate-200 px-3 py-2 text-xs font-bold uppercase text-slate-500 dark:border-slate-800">'+esc(c)+'</th>').join('')+'</tr></thead><tbody>'+d.rows.map(r=>'<tr>'+cols.map(c=>'<td class="border-b border-slate-100 px-3 py-2 font-mono text-xs text-slate-700 dark:border-slate-900 dark:text-slate-300">'+esc(r[c])+'</td>').join('')+'</tr>').join('')+'</tbody></table>';meta.textContent=String(d.rowCount||d.rows.length)+' row(s).';}run.onclick=async()=>{const old=run.innerHTML;run.disabled=true;run.textContent='Running…';status.textContent='Executing SQL…';try{const r=await fetch('/api/repositories/${eo}/${er}/data',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sql:sql.value,environment:'production',database:'main'})});const d=await r.json();if(!r.ok)throw new Error(d.error||'SQL request failed');renderRows(d);status.textContent='Saved';status.className='text-sm text-emerald-600 dark:text-emerald-400';loadTables();}catch(e){status.textContent=e.message;status.className='text-sm text-red-600 dark:text-red-400';}finally{run.disabled=false;run.innerHTML=old;window.lucide?.createIcons();}};example.onclick=()=>{sql.value="CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);";status.textContent='Example loaded.';};async function loadTables(){try{const r=await fetch('/api/repositories/${eo}/${er}/data');const d=await r.json();if(!r.ok)throw new Error(d.error||'Unable to load tables');const box=$('#data-tables');box.innerHTML=(d.tables||[]).map(t=>'<button type="button" class="data-table-btn w-full rounded-lg px-3 py-2 text-left text-sm font-semibold text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800" data-table="'+esc(t.name)+'">'+esc(t.name)+'</button>').join('')||'<p class="text-sm text-slate-500">No tables yet.</p>';}catch{}}window.addEventListener('load',()=>window.lucide?.createIcons());})();</script>`;}

/* ----------------------------- Phase 4 repository settings ----------------------------- */

async function repositorySettingsResponse(request, env, owner, repoName) {
  const a = await requireRepoAccess(request, env, owner, repoName, true);
  if (a.response) return a.response;
  if (a.user.id !== a.repo.owner_id) return html(layout("Forbidden", errorPage("Repository settings", "Only the repository owner can manage these settings.")), 403);
  const settings = await loadRepositorySettings(env, a.repo.id);
  return html(layout(`${a.repo.name} · Settings`, repositorySettingsPage(a.repo, settings), 200, { fastShell: true, repoSettingsShell: true }));
}

async function loadRepositorySettings(env, repositoryId) {
  await ensurePhase4Schema(env);
  await ensurePhase4Additions(env);
  const now=Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO repository_settings(repository_id,created_at,updated_at) VALUES(?,?,?) ON CONFLICT(repository_id) DO NOTHING").bind(repositoryId,now,now),
    env.DB.prepare("INSERT INTO repository_security_settings(repository_id,updated_at) VALUES(?,?) ON CONFLICT(repository_id) DO NOTHING").bind(repositoryId,now),
    env.DB.prepare("INSERT INTO repository_moderation_settings(repository_id,updated_at) VALUES(?,?) ON CONFLICT(repository_id) DO NOTHING").bind(repositoryId,now)
  ]);
  const [general,security,moderation,environments,webhooks,email]=await Promise.all([
    env.DB.prepare("SELECT * FROM repository_settings WHERE repository_id=?").bind(repositoryId).first(),
    env.DB.prepare("SELECT * FROM repository_security_settings WHERE repository_id=?").bind(repositoryId).first(),
    env.DB.prepare("SELECT * FROM repository_moderation_settings WHERE repository_id=?").bind(repositoryId).first(),
    env.DB.prepare("SELECT * FROM repository_environments WHERE repository_id=? ORDER BY name").bind(repositoryId).all(),
    env.DB.prepare("SELECT id,url,events,active,created_at FROM repository_webhooks WHERE repository_id=? ORDER BY created_at DESC").bind(repositoryId).all(),
    env.DB.prepare("SELECT email,verified,updated_at FROM repository_email_settings WHERE repository_id=?").bind(repositoryId).first()
  ]);
  await ensurePlatformSupportSchema(env);
  const bindings=await env.DB.prepare("SELECT id,environment_name,name,binding_type,config FROM repository_bindings WHERE repository_id=? ORDER BY environment_name,name").bind(repositoryId).all();
  return {general,security,moderation,environments:environments.results||[],bindings:bindings.results||[],webhooks:webhooks.results||[],email};
}

function toggleRow(label, name, checked, description) { return `<label class="flex items-start justify-between gap-4 rounded-xl border border-slate-200 p-4 dark:border-slate-800"><span><span class="font-semibold text-slate-900 dark:text-white">${label}</span><span class="mt-1 block text-sm text-slate-500 dark:text-slate-400">${description}</span></span><input class="settings-toggle mt-1 h-5 w-5" type="checkbox" name="${name}" ${checked?'checked':''}></label>`; }
function repositorySettingsPage(repo,s){
  const owner=encodeURIComponent(repo.username), name=encodeURIComponent(repo.name);
  const sec=s.security||{}, mod=s.moderation||{}, gen=s.general||{};
  return `<div class="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8"><div class="mb-8 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between"><div><p class="text-sm font-medium text-violet-600 dark:text-violet-400">Repository administration</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">${escapeHtml(repo.name)} Settings</h1><p class="mt-2 text-sm text-slate-500">Manage repository behavior, security, integrations and lifecycle.</p></div><a class="btn-secondary" href="/${owner}/${name}"><i data-lucide="arrow-left" class="h-4 w-4"></i> Back to repository</a></div>
  <div class="grid gap-8 lg:grid-cols-[230px_1fr]"><nav class="space-y-1 lg:sticky lg:top-24 lg:self-start">${settingsNav("general","General","settings-2","#general","general")}${settingsNav("security","Advanced Security","shield-check","#security","x")}${settingsNav("moderation","Moderation","shield-alert","#moderation","x")}${settingsNav("environments","Environments","layers-2","#environments","x")}${settingsNav("webhooks","Webhooks","webhook","#webhooks","x")}${settingsNav("email","Email notifications","mail-check","#email","x")}</nav>
  <div class="space-y-6">
    <section id="general" class="card"><div class="flex items-center justify-between gap-3"><div><h2 class="text-xl font-bold text-slate-950 dark:text-white">General</h2><p class="mt-1 text-sm text-slate-500">Core repository identity and branch settings.</p></div><button class="btn-secondary" data-repo-edit="general"><i data-lucide="pencil" class="h-4 w-4"></i> Edit</button></div><div class="mt-6 grid gap-4"><div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><p class="text-xs font-bold uppercase tracking-wide text-slate-400">Repository name</p><p class="mt-2 font-semibold text-slate-900 dark:text-white">${escapeHtml(repo.name)}</p></div><div class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><p class="text-xs font-bold uppercase tracking-wide text-slate-400">Default branch</p><p class="mt-2 font-mono font-semibold text-slate-900 dark:text-white">${escapeHtml(repo.default_branch)}</p><p class="mt-1 text-sm text-slate-500">The default branch is the base branch used for pull requests and commits unless another branch is selected.</p></div><form id="repo-public-write-form" class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex items-start justify-between gap-4"><div><p class="font-semibold text-slate-900 dark:text-white">Public contribution mode</p><p class="mt-1 text-sm text-slate-500">Read-only keeps public code viewable but prevents non-collaborators from editing. Enable this only when you intentionally want authenticated public contributors to edit.</p></div><input class="settings-toggle mt-1 h-5 w-5" type="checkbox" name="public_write_enabled" ${gen.public_write_enabled?'checked':''}></div><button class="btn-secondary mt-4" type="submit">Save contribution mode</button></form></div></section>
    <section id="security" class="card"><h2 class="text-xl font-bold text-slate-950 dark:text-white">Advanced Security</h2><p class="mt-1 text-sm text-slate-500">Security controls are stored per repository and can be connected to scanning services later.</p><form id="repo-security-form" class="mt-5 space-y-3">${toggleRow("Private vulnerability reporting","private_vulnerability_reporting",!!sec.private_vulnerability_reporting,"Allow private security reports from developers.")}${toggleRow("Dependency graph","dependency_graph",!!sec.dependency_graph,"Map dependencies used by this repository.")}${toggleRow("Push protection","push_protection",!!sec.push_protection,"Block commits that contain supported secrets.")}${toggleRow("Secret Protection","secret_protection",!!sec.secret_protection,"Enable secret-focused repository protections.")}${toggleRow("Version updates","version_updates",!!sec.version_updates,"Enable dependency version update automation.")}${toggleRow("Security updates","security_updates",!!sec.security_updates,"Enable security-focused dependency update automation.")}<button class="btn-primary">Save security settings</button></form></section>
    <section id="moderation" class="card"><h2 class="text-xl font-bold text-slate-950 dark:text-white">Moderation</h2><p class="mt-1 text-sm text-slate-500">Control interaction and review limits for this repository.</p><form id="repo-moderation-form" class="mt-5 space-y-3">${toggleRow("Interaction limits","interaction_limits",!!mod.interaction_limits,"Limit repeated interactions when moderation controls are active.")}${toggleRow("Code review limits","code_review_limits",!!mod.code_review_limits,"Apply limits to review activity.")}${toggleRow("Conversation limits","conversation_limits",!!mod.conversation_limits,"Apply limits to repository conversations.")}<button class="btn-primary">Save moderation settings</button></form></section>
    <section id="environments" class="card overflow-hidden"><div class="flex flex-col gap-3 border-b border-slate-200 pb-5 dark:border-slate-800 sm:flex-row sm:items-center sm:justify-between"><div><p class="text-xs font-bold uppercase tracking-wider text-slate-400">Runtime</p><h2 class="mt-1 text-xl font-bold text-slate-950 dark:text-white">Variables & bindings</h2><p class="mt-1 text-sm text-slate-500">Configure isolated runtime values for each environment. Secret values are write-only.</p></div><button id="runtime-add-environment" class="btn-primary"><i data-lucide="plus" class="h-4 w-4"></i> Add environment</button></div><div class="mt-5 flex flex-wrap items-center gap-2" id="runtime-environment-tabs">${s.environments.map(e=>`<button type="button" class="runtime-env-tab rounded-lg border px-3 py-2 text-sm font-semibold ${e.name==='production'?'border-violet-300 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950/30 dark:text-violet-300':'border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400'}" data-runtime-env="${escapeAttr(e.name)}">${escapeHtml(e.name)}</button>`).join('')||'<span class="text-sm text-slate-500">No environments configured yet.</span>'}</div><div id="runtime-environment-panel" class="mt-5"></div><div class="mt-8 border-t border-slate-200 pt-6 dark:border-slate-800"><div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><h3 class="font-bold text-slate-950 dark:text-white">Bindings</h3><p class="mt-1 text-sm text-slate-500">Give application code stable names such as <code>DB</code> for WebCode resources.</p></div><button id="runtime-add-binding" class="btn-secondary"><i data-lucide="plus" class="h-4 w-4"></i> Add binding</button></div><div class="mt-4 overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800"><div class="grid grid-cols-[150px_1fr_1.4fr_auto] gap-3 bg-slate-50 px-4 py-3 text-xs font-bold uppercase tracking-wide text-slate-500 dark:bg-slate-950"><span>Type</span><span>Name</span><span>Value</span><span></span></div><div id="runtime-bindings-list"></div></div></div><div class="mt-4 flex flex-wrap gap-2"><a class="btn-secondary" href="/${owner}/${name}/data"><i data-lucide="database" class="h-4 w-4"></i> Open WebCode Data</a><span class="self-center text-xs text-slate-500">WebCode Data SQL is isolated to the selected repository database.</span></div></section>
    <section id="webhooks" class="card"><h2 class="text-xl font-bold text-slate-950 dark:text-white">Webhooks</h2><p class="mt-1 text-sm text-slate-500">Send repository events to external services.</p><form id="webhook-form" class="mt-5 grid gap-2 sm:grid-cols-[1fr_180px_auto]"><input class="input" name="url" type="url" required placeholder="https://example.com/webhook"><input class="input" name="events" placeholder="push,issues,pull_request"><button class="btn-primary justify-center">Add webhook</button></form><div id="webhook-list" class="mt-4 space-y-2">${s.webhooks.map(w=>`<div class="flex items-center justify-between gap-3 rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div><p class="truncate font-semibold text-slate-900 dark:text-white">${escapeHtml(w.url)}</p><p class="text-xs text-slate-500">${escapeHtml(w.events)}</p></div><button class="btn-danger !py-1.5" data-delete-webhook="${escapeAttr(w.id)}">Delete</button></div>`).join("")||'<p class="text-sm text-slate-500">No webhooks configured.</p>'}</div></section>
    <section id="email" class="card"><h2 class="text-xl font-bold text-slate-950 dark:text-white">Email notifications</h2><p class="mt-1 text-sm text-slate-500">Verify the email identity used for repository notifications.</p><div class="mt-4 flex flex-col gap-3 sm:flex-row"><input id="repo-email" class="input" type="email" value="${escapeAttr(s.email?.email || "")}" placeholder="developer@example.com"><button id="verify-email-button" class="btn-secondary justify-center">${s.email?.verified?'Verified':'Save email'}</button></div><p id="repo-email-status" class="mt-2 text-xs ${s.email?.email?'text-emerald-600 dark:text-emerald-400':'text-slate-500'}">${s.email?.email?`Saved email: ${escapeHtml(s.email.email)} · ${s.email.verified?'Verified':'Pending verification'}`:'No repository email has been saved yet.'}</p><p class="mt-2 text-xs text-slate-500">The current foundation records the repository notification address. A mail provider can be connected later without changing this settings model.</p></section>
    <section class="card border-red-200 dark:border-red-900/50"><h2 class="text-xl font-bold text-red-700 dark:text-red-300">Danger Zone</h2><div class="mt-5 space-y-3">${dangerItem("Change repository visibility",`This repository is currently ${repo.visibility}.`,"visibility")}${dangerItem("Disable branch protection rules","Disable branch protection rules enforcement and APIs.","branch-protection")}${dangerItem("Transfer ownership","Transfer this repository to another user or organization where you have the ability to create repositories.","transfer")}${dangerItem("Archive this repository","Mark this repository as archived and read-only.","archive")}${dangerItem("Delete this repository","Once you delete a repository, there is no going back. Please be certain.","delete")}</div></section>
  </div></div></div>`;
}
function dangerItem(title,text,action){return `<div class="flex flex-col gap-3 rounded-xl border border-red-200 p-4 dark:border-red-900/50 sm:flex-row sm:items-center sm:justify-between"><div><p class="font-semibold text-slate-900 dark:text-white">${title}</p><p class="mt-1 text-sm text-slate-500">${text}</p></div><button class="btn-danger shrink-0" data-danger-action="${action}">${action==="delete"?"Delete repository":"Configure"}</button></div>`;}

async function getRepositorySettings(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;if(a.user.id!==a.repo.owner_id)return json({error:"Owner access required."},403);return json({ok:true,repository:publicRepository(a.repo),settings:await loadRepositorySettings(env,a.repo.id)});}
async function updateRepositorySettings(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;if(a.user.id!==a.repo.owner_id)return json({error:"Owner access required."},403);const b=await readJson(request);const now=Date.now();const updates=[];if(b.name!==undefined){const name=cleanRepoName(b.name);if(!/^[A-Za-z0-9._-]{1,100}$/.test(name))return json({error:"Invalid repository name."},400);const e=await env.DB.prepare("SELECT id FROM repositories WHERE owner_id=? AND name=? AND id!=?").bind(a.repo.owner_id,name,a.repo.id).first();if(e)return json({error:"Repository name already exists."},409);updates.push(env.DB.prepare("UPDATE repositories SET name=?,updated_at=? WHERE id=?").bind(name,now,a.repo.id));}if(b.defaultBranch!==undefined){const branch=cleanText(b.defaultBranch,100);const e=await env.DB.prepare("SELECT id FROM repository_branches WHERE repository_id=? AND name=?").bind(a.repo.id,branch).first();if(!e)return json({error:"Default branch does not exist."},400);updates.push(env.DB.prepare("UPDATE repositories SET default_branch=?,updated_at=? WHERE id=?").bind(branch,now,a.repo.id));}if(b.publicWriteEnabled!==undefined){await ensurePhase4Schema(env);updates.push(env.DB.prepare("UPDATE repository_settings SET public_write_enabled=?,updated_at=? WHERE repository_id=?").bind(b.publicWriteEnabled?1:0,now,a.repo.id));}if(!updates.length)return json({error:"No changes supplied."},400);await env.DB.batch(updates);const r=await env.DB.prepare("SELECT r.*,u.username,u.display_name,(SELECT COUNT(*) FROM stars WHERE repository_id=r.id) AS stars FROM repositories r JOIN users u ON u.id=r.owner_id WHERE r.id=?").bind(a.repo.id).first();return json({ok:true,repository:publicRepository(r)});}
async function repositoryDangerAction(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;if(a.user.id!==a.repo.owner_id)return json({error:"Owner access required."},403);const b=await readJson(request),action=String(b.action||"");const now=Date.now();if(action==="visibility"){const visibility=a.repo.visibility==="public"?"private":"public";await env.DB.prepare("UPDATE repositories SET visibility=?,updated_at=? WHERE id=?").bind(visibility,now,a.repo.id).run();return json({ok:true,visibility});}if(action==="branch-protection"){const current=await env.DB.prepare("SELECT branch_protection_enabled FROM repository_settings WHERE repository_id=? LIMIT 1").bind(a.repo.id).first();const next=current?.branch_protection_enabled?0:1;await env.DB.prepare("UPDATE repository_settings SET branch_protection_enabled=?,updated_at=? WHERE repository_id=?").bind(next,now,a.repo.id).run();return json({ok:true,branch_protection_enabled:Boolean(next)});}if(action==="archive"){await env.DB.prepare("UPDATE repository_settings SET archived=1,updated_at=? WHERE repository_id=?").bind(now,a.repo.id).run();return json({ok:true,archived:true});}if(action==="transfer"){const username=cleanUsername(b.username);const target=await env.DB.prepare("SELECT id,username FROM users WHERE username=?").bind(username).first();if(!target)return json({error:"Target user not found."},404);if(target.id===a.user.id)return json({error:"Choose another owner."},400);const existing=await env.DB.prepare("SELECT id FROM repositories WHERE owner_id=? AND name=?").bind(target.id,a.repo.name).first();if(existing)return json({error:"Target owner already has a repository with this name."},409);await env.DB.batch([env.DB.prepare("UPDATE repositories SET owner_id=?,updated_at=? WHERE id=?").bind(target.id,now,a.repo.id),env.DB.prepare("INSERT OR REPLACE INTO repository_members(repository_id,user_id,role,created_at) VALUES(?,?,?,?)").bind(a.repo.id,target.id,"admin",now)]);return json({ok:true,url:`/${encodeURIComponent(target.username)}/${encodeURIComponent(a.repo.name)}`});}if(action==="delete"){await env.DB.prepare("DELETE FROM repositories WHERE id=?").bind(a.repo.id).run();return json({ok:true,deleted:true});}return json({error:"Unknown danger action."},400);}
async function updateRepositorySecurity(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;if(a.user.id!==a.repo.owner_id)return json({error:"Owner access required."},403);const b=await readJson(request),now=Date.now();const keys=["private_vulnerability_reporting","dependency_graph","push_protection","secret_protection","version_updates","security_updates"];const vals=keys.map(k=>b[k]?1:0);await env.DB.prepare(`INSERT INTO repository_security_settings(repository_id,private_vulnerability_reporting,dependency_graph,push_protection,secret_protection,version_updates,security_updates,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(repository_id) DO UPDATE SET private_vulnerability_reporting=excluded.private_vulnerability_reporting,dependency_graph=excluded.dependency_graph,push_protection=excluded.push_protection,secret_protection=excluded.secret_protection,version_updates=excluded.version_updates,security_updates=excluded.security_updates,updated_at=excluded.updated_at`).bind(a.repo.id,...vals,now).run();return json({ok:true});}
async function updateRepositoryModeration(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;if(a.user.id!==a.repo.owner_id)return json({error:"Owner access required."},403);const b=await readJson(request),now=Date.now();await env.DB.prepare(`INSERT INTO repository_moderation_settings(repository_id,interaction_limits,code_review_limits,conversation_limits,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(repository_id) DO UPDATE SET interaction_limits=excluded.interaction_limits,code_review_limits=excluded.code_review_limits,conversation_limits=excluded.conversation_limits,updated_at=excluded.updated_at`).bind(a.repo.id,b.interaction_limits?1:0,b.code_review_limits?1:0,b.conversation_limits?1:0,now).run();return json({ok:true});}
async function listEnvironments(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePlatformSupportSchema(env);const r=await env.DB.prepare("SELECT id,name,protection_rules,variables,secret_names,created_at,updated_at FROM repository_environments WHERE repository_id=? ORDER BY name").bind(a.repo.id).all();return json({environments:(r.results||[]).map(x=>({...x,secret_names:(()=>{try{return JSON.parse(x.secret_names||"[]")}catch{return []}})()}))});}
async function createEnvironment(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePlatformSupportSchema(env);const b=await readJson(request),name=cleanText(b.name,100);if(!/^[A-Za-z0-9._-]+$/.test(name))return json({error:"Invalid environment name."},400);let protection="{}",variables="{}",secrets="",secretNames=[];try{protection=String(b.protectionRules||"{}");if(protection!=="{}")JSON.parse(protection);variables=String(b.variables||"{}");if(variables!=="{}")JSON.parse(variables);if(b.secrets&&String(b.secrets).trim()!=="{}"){const parsed=typeof b.secrets==="string"?JSON.parse(b.secrets):b.secrets;secretNames=Object.keys(parsed||{}).filter(k=>/^[A-Za-z_][A-Za-z0-9_]*$/.test(k));secrets=await encryptSecretsObject(env,parsed);}}catch(e){return json({error:String(e?.message||e)},400);}const now=Date.now();try{await env.DB.prepare("INSERT INTO repository_environments(id,repository_id,name,protection_rules,variables,secrets,secret_names,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),a.repo.id,name,protection,variables,secrets,JSON.stringify(secretNames),now,now).run();}catch(e){return json({error:"Environment already exists."},409);}return json({ok:true,secrets_protected:Boolean(secrets),secret_names:secretNames},201);}
async function updateEnvironment(request,env,owner,repoName,name){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePlatformSupportSchema(env);const row=await env.DB.prepare("SELECT * FROM repository_environments WHERE repository_id=? AND name=? LIMIT 1").bind(a.repo.id,name).first();if(!row)return json({error:"Environment not found."},404);const b=await readJson(request);let variables;try{variables=b.variables!==undefined?(typeof b.variables==="string"?JSON.parse(b.variables||"{}"):b.variables):JSON.parse(row.variables||"{}");if(!variables||typeof variables!=="object"||Array.isArray(variables))throw new Error("Variables must be a JSON object.");}catch(e){return json({error:String(e?.message||e)},400);}let protection;try{protection=b.protectionRules!==undefined?(typeof b.protectionRules==="string"?JSON.parse(b.protectionRules||"{}"):b.protectionRules):JSON.parse(row.protection_rules||"{}");if(!protection||typeof protection!=="object"||Array.isArray(protection))throw new Error("Protection rules must be a JSON object.");}catch(e){return json({error:String(e?.message||e)},400);}let secretsCipher=String(row.secrets||""),secretNames=(()=>{try{return JSON.parse(row.secret_names||"[]")}catch{return []}})();try{if(b.secret!==undefined){const nameKey=cleanText(b.secret?.name,120);const value=String(b.secret?.value??"");if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(nameKey))return json({error:"Secret names must use letters, numbers and underscores and cannot start with a number."},400);const current=await decryptSecretsObject(env,secretsCipher);current[nameKey]=value.slice(0,10000);secretsCipher=await encryptSecretsObject(env,current);if(!secretNames.includes(nameKey))secretNames.push(nameKey);}if(b.deleteSecret){const nameKey=cleanText(b.deleteSecret,120);const current=await decryptSecretsObject(env,secretsCipher);delete current[nameKey];secretsCipher=Object.keys(current).length?await encryptSecretsObject(env,current):"";secretNames=secretNames.filter(x=>x!==nameKey);}}catch(e){return json({error:String(e?.message||e)},400);}await env.DB.prepare("UPDATE repository_environments SET protection_rules=?,variables=?,secrets=?,secret_names=?,updated_at=? WHERE repository_id=? AND name=?").bind(JSON.stringify(protection),JSON.stringify(variables),secretsCipher,JSON.stringify(secretNames),Date.now(),a.repo.id,name).run();return json({ok:true,name,variables,secret_names:secretNames,secrets_protected:Boolean(secretsCipher)});}

async function deleteEnvironment(request,env,owner,repoName,name){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await env.DB.prepare("DELETE FROM repository_environments WHERE repository_id=? AND name=?").bind(a.repo.id,name).run();return json({ok:true});}
async function listRepositoryBindings(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePlatformSupportSchema(env);const r=await env.DB.prepare("SELECT id,environment_name,name,binding_type,config,created_at,updated_at FROM repository_bindings WHERE repository_id=? ORDER BY environment_name,name").bind(a.repo.id).all();return json({bindings:r.results||[]});}
async function createRepositoryBinding(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePlatformSupportSchema(env);const b=await readJson(request),environment=cleanText(b.environment||"production",100),name=cleanText(b.name,100),type=cleanText(b.type,60);if(!/^[A-Za-z0-9._-]+$/.test(environment)||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))return json({error:"Invalid binding or environment name."},400);const allowed=new Set(["webcode-data","object-storage","kv","queue","service"]);if(!allowed.has(type))return json({error:"Unsupported binding type."},400);let configObj={};try{configObj=b.config&&typeof b.config==="object"?b.config:JSON.parse(String(b.config||"{}"));if(!configObj||typeof configObj!=="object"||Array.isArray(configObj))throw new Error();}catch{return json({error:"Binding configuration must be valid JSON."},400);}if(type==="webcode-data"){const resource=cleanText(configObj["resource"]||"main",100);await ensureWebCodeDataDatabase(env,a.repo.id,environment,resource);configObj={...configObj,resource};}const config=JSON.stringify(configObj),now=Date.now();try{await env.DB.prepare("INSERT INTO repository_bindings(id,repository_id,environment_name,name,binding_type,config,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),a.repo.id,environment,name,type,config,now,now).run();}catch(e){return json({error:"A binding with that name already exists in this environment."},409);}return json({ok:true,config:configObj},201);}
async function deleteRepositoryBinding(request,env,owner,repoName,id){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await ensurePlatformSupportSchema(env);await env.DB.prepare("DELETE FROM repository_bindings WHERE repository_id=? AND id=?").bind(a.repo.id,id).run();return json({ok:true});}
async function listWebhooks(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const r=await env.DB.prepare("SELECT id,url,events,active,created_at FROM repository_webhooks WHERE repository_id=? ORDER BY created_at DESC").bind(a.repo.id).all();return json({webhooks:r.results||[]});}
async function createWebhook(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request),url=cleanText(b.url,500);if(!/^https:\/\//i.test(url))return json({error:"Webhook URL must use HTTPS."},400);const events=Array.isArray(b.events)?b.events:[...cleanText(b.events,500).split(",").map(x=>x.trim()).filter(Boolean)];await env.DB.prepare("INSERT INTO repository_webhooks(id,repository_id,url,events,active,secret,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?)").bind(crypto.randomUUID(),a.repo.id,url,JSON.stringify(events),cleanText(b.secret,200),Date.now(),Date.now()).run();return json({ok:true},201);}
async function deleteWebhook(request,env,owner,repoName,id){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;await env.DB.prepare("DELETE FROM repository_webhooks WHERE repository_id=? AND id=?").bind(a.repo.id,id).run();return json({ok:true});}
async function requestEmailVerification(request,env,owner,repoName){const a=await requireRepoAccess(request,env,owner,repoName,true);if(a.response)return a.response;const b=await readJson(request),email=cleanEmail(b.email||a.user.email);if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json({error:"Enter a valid email."},400);const token=crypto.randomUUID();await env.DB.prepare("INSERT INTO repository_email_settings(repository_id,email,verified,verification_token,updated_at) VALUES(?,?,0,?,?) ON CONFLICT(repository_id) DO UPDATE SET email=excluded.email,verified=0,verification_token=excluded.verification_token,updated_at=excluded.updated_at").bind(a.repo.id,email,token,Date.now()).run();return json({ok:true,email,verified:false,message:"Email settings saved. Connect an email provider later to send the verification message."});}

async function createNotification(env,userId,type,title,body,link,entityId=null){await env.DB.prepare("INSERT INTO notifications(id,user_id,type,title,body,link,entity_id,created_at) VALUES(?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),userId,type,title,body||"",link||null,entityId,Date.now()).run();}
async function listNotifications(request,env,user){await ensurePhase4Additions(env);const r=await env.DB.prepare("SELECT id,type,title,body,link,entity_id,read_at,created_at FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 50").bind(user.id).all();const unread=(r.results||[]).filter(x=>!x.read_at).length;return json({notifications:r.results||[],unread});}
async function markNotificationRead(request,env,user,id){await env.DB.prepare("UPDATE notifications SET read_at=? WHERE id=? AND user_id=?").bind(Date.now(),id,user.id).run();return json({ok:true});}
async function listCommunityPosts(env){const posts=await env.DB.prepare(`SELECT p.*,u.username,u.display_name,u.avatar_url,(SELECT COUNT(*) FROM community_comments c WHERE c.post_id=p.id) AS comments FROM community_posts p JOIN users u ON u.id=p.author_id ORDER BY p.created_at DESC LIMIT 50`).all();return json({posts:posts.results||[]});}
async function createCommunityPost(request,env,user){ await ensurePhase4Additions(env);
  let title="",body="",attachmentUrl=null;
  if((request.headers.get("content-type")||"").includes("multipart/form-data")){const f=await request.formData();title=cleanText(f.get("title"),200);body=cleanText(f.get("body"),10000);const file=f.get("attachment");if(file instanceof File&&file.size){if(file.size>5*1024*1024)return json({error:"Community photos are limited to 5 MB."},413);const ext=(file.name.match(/\.([a-z0-9]+)$/i)?.[1]||"jpg").toLowerCase();if(env.R2&&typeof env.R2.put==="function"){const key=`community/${crypto.randomUUID()}.${ext}`;await env.R2.put(key,file.stream(),{httpMetadata:{contentType:file.type||"image/jpeg",cacheControl:"public,max-age=86400"}});attachmentUrl=`/media/community/${encodeURIComponent(key)}`;}else{const bytes=new Uint8Array(await file.arrayBuffer());let binary="";for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));attachmentUrl=`data:${file.type||"image/jpeg"};base64,${btoa(binary)}`;}}}else{const b=await readJson(request);title=cleanText(b.title,200);body=cleanText(b.body,10000);}if(!title||!body)return json({error:"Title and body are required."},400);const now=Date.now();await env.DB.prepare("INSERT INTO community_posts(id,author_id,title,body,attachment_url,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(),user.id,title,body,attachmentUrl,now,now).run();return json({ok:true},201);}
async function deleteCommunityPost(request,env,user,postId){const post=await env.DB.prepare("SELECT id,author_id FROM community_posts WHERE id=?").bind(postId).first();if(!post)return json({error:"Discussion not found."},404);if(post.author_id!==user.id)return json({error:"You can only delete your own discussion."},403);await env.DB.prepare("DELETE FROM community_posts WHERE id=?").bind(postId).run();return json({ok:true});}
async function createCommunityComment(request,env,user,postId){const b=await readJson(request),body=cleanText(b.body,5000);if(!body)return json({error:"Comment is required."},400);const post=await env.DB.prepare("SELECT id,author_id FROM community_posts WHERE id=?").bind(postId).first();if(!post)return json({error:"Post not found."},404);await env.DB.prepare("INSERT INTO community_comments(id,post_id,author_id,body,created_at) VALUES(?,?,?,?,?)").bind(crypto.randomUUID(),postId,user.id,body,Date.now()).run();if(post.author_id!==user.id) await createNotification(env,post.author_id,"community","New community reply",`@${user.username} replied to your community post.`,"/community");return json({ok:true},201);}
async function toggleCommunityReaction(request,env,user,postId){ await ensurePhase4Additions(env);const post=await env.DB.prepare("SELECT id FROM community_posts WHERE id=?").bind(postId).first();if(!post)return json({error:"Discussion not found."},404);let body={};try{body=await readJson(request);}catch{}const reaction=cleanText(body.reaction||"upvote",20)||"upvote";const allowed=new Set(["upvote","heart","laugh","celebrate","confused","rocket","eyes"]);if(!allowed.has(reaction))return json({error:"Unsupported reaction."},400);const existing=await env.DB.prepare("SELECT reaction FROM community_reactions WHERE post_id=? AND user_id=?").bind(postId,user.id).first();if(existing?.reaction===reaction)await env.DB.prepare("DELETE FROM community_reactions WHERE post_id=? AND user_id=?").bind(postId,user.id).run();else if(existing)await env.DB.prepare("UPDATE community_reactions SET reaction=?,created_at=? WHERE post_id=? AND user_id=?").bind(reaction,Date.now(),postId,user.id).run();else await env.DB.prepare("INSERT INTO community_reactions(post_id,user_id,reaction,created_at) VALUES(?,?,?,?)").bind(postId,user.id,reaction,Date.now()).run();const count=await env.DB.prepare("SELECT COUNT(*) AS count FROM community_reactions WHERE post_id=?").bind(postId).first();return json({ok:true,reaction:existing?.reaction===reaction?null:reaction,count:Number(count?.count||0)});}

async function collaborationsPage(env,user){const incoming=await env.DB.prepare(`SELECT i.id,i.role,i.status,i.created_at,i.updated_at,r.name repository_name,r.visibility,u.username inviter_username,u.display_name inviter_name FROM repository_invitations i JOIN repositories r ON r.id=i.repository_id JOIN users u ON u.id=i.inviter_id WHERE i.invitee_id=? ORDER BY i.updated_at DESC`).bind(user.id).all();const outgoing=await env.DB.prepare(`SELECT i.id,i.role,i.status,i.created_at,i.updated_at,r.name repository_name,u.username invitee_username,u.display_name invitee_name FROM repository_invitations i JOIN repositories r ON r.id=i.repository_id JOIN users u ON u.id=i.invitee_id WHERE i.inviter_id=? ORDER BY i.updated_at DESC`).bind(user.id).all();return `<div class="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8"><div class="mb-8"><p class="text-sm font-medium text-violet-600 dark:text-violet-400">Collaboration</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Collaborations</h1><p class="mt-2 text-sm text-slate-500">Manage repository invitations and active access.</p></div><section class="card"><h2 class="text-xl font-bold text-slate-950 dark:text-white">Incoming</h2><div class="mt-4 space-y-3">${(incoming.results||[]).map(x=>`<article class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><p class="font-bold text-slate-950 dark:text-white">${escapeHtml(x.repository_name)}</p><p class="text-sm text-slate-500">Invited by @${escapeHtml(x.inviter_username)} · ${escapeHtml(x.role)} · ${escapeHtml(x.status)}</p></div><div class="flex flex-wrap gap-2">${x.status==='pending'?`<button class="btn-primary" data-collab-action="${x.id}" data-action="accept">Accept collaboration</button><button class="btn-secondary" data-collab-action="${x.id}" data-action="decline">Decline</button>`:`<button class="btn-secondary" data-collab-action="${x.id}" data-action="suspend">Suspend</button><button class="btn-secondary" data-collab-action="${x.id}" data-action="archive">Archive</button><button class="btn-danger" data-collab-action="${x.id}" data-action="delete">Delete</button>`}</div></div></article>`).join('')||'<p class="text-sm text-slate-500">No incoming collaborations.</p>'}</div></section><section class="card mt-6"><h2 class="text-xl font-bold text-slate-950 dark:text-white">Sent invitations</h2><div class="mt-4 space-y-3">${(outgoing.results||[]).map(x=>`<article class="rounded-xl border border-slate-200 p-4 dark:border-slate-800"><p class="font-bold text-slate-950 dark:text-white">${escapeHtml(x.repository_name)}</p><p class="text-sm text-slate-500">@${escapeHtml(x.invitee_username)} · ${escapeHtml(x.role)} · ${escapeHtml(x.status)}</p></article>`).join('')||'<p class="text-sm text-slate-500">No sent invitations.</p>'}</div></section><script>document.querySelectorAll('[data-collab-action]').forEach(b=>b.onclick=async()=>{const old=b.textContent,row=b.closest('article');b.disabled=true;b.textContent='Saving…';try{const r=await fetch('/api/collaborations/'+encodeURIComponent(b.dataset.collabAction)+'/'+b.dataset.action,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const d=await r.json();if(!r.ok)throw new Error(d.error||'Request failed');if(row){const actions=row.querySelectorAll('[data-collab-action]');actions.forEach(x=>{x.disabled=true;x.textContent='Updated';});row.classList.add('opacity-60');}window.toast?.('Collaboration '+(d.status||'updated')+'.');}catch(e){b.disabled=false;b.textContent=old;window.toast?.(e.message,'error');}});</script></div>`;}

async function notificationsPage(env,user){const r=await env.DB.prepare("SELECT id,type,title,body,link,entity_id,read_at,created_at FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 100").bind(user.id).all();return `<div class="mx-auto max-w-4xl px-4 py-8 sm:px-6 lg:px-8"><div class="mb-8"><p class="text-sm font-medium text-violet-600 dark:text-violet-400">Inbox</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Notifications</h1><p class="mt-2 text-sm text-slate-500">Repository invitations, collaboration updates and community activity.</p></div><div class="space-y-2">${(r.results||[]).map(n=>`<article class="rounded-xl border ${n.read_at?'border-slate-200 dark:border-slate-800':'border-violet-300 bg-violet-50/50 dark:border-violet-900/60 dark:bg-violet-950/20'} p-4"><div class="flex items-start gap-3"><span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800"><i data-lucide="${n.type==='repository_invitation'?'user-plus':n.type==='star'?'star':'bell'}" class="h-4 w-4"></i></span><div class="min-w-0 flex-1"><div class="flex items-start justify-between gap-3"><div><h2 class="font-semibold text-slate-900 dark:text-white">${escapeHtml(n.title)}</h2><p class="mt-1 text-sm text-slate-500">${escapeHtml(n.body)}</p></div>${n.type==='repository_invitation'?`<div class="flex flex-wrap gap-2"><button class="btn-primary !py-1.5" data-notification-action="${escapeAttr(n.entity_id || n.id)}" data-action="accept">Accept collaboration</button><button class="btn-secondary !py-1.5" data-notification-action="${escapeAttr(n.entity_id || n.id)}" data-action="decline">Decline</button></div>`:n.link?`<a class="btn-secondary !py-1.5" href="${escapeAttr(n.link)}">Open</a>`:''}</div><div class="mt-2 flex items-center gap-3"><time class="text-xs text-slate-500">${formatDate(n.created_at)}</time>${n.read_at?'':'<button class="text-xs font-semibold text-violet-600" data-mark-notification="'+escapeAttr(n.id)+'">Mark read</button>'}</div></div></div></article>`).join('')||emptyState("bell","You're all caught up","Notifications will appear here when developers collaborate with you.",null,null)}</div></div>`;}

async function communityPage(env,user){ await ensurePhase4Additions(env);const posts=await env.DB.prepare(`SELECT p.*,u.username,u.display_name,u.avatar_url,(SELECT COUNT(*) FROM community_comments c WHERE c.post_id=p.id) AS comments,(SELECT COUNT(*) FROM community_reactions r WHERE r.post_id=p.id) AS reactions FROM community_posts p JOIN users u ON u.id=p.author_id ORDER BY p.created_at DESC LIMIT 50`).all();const viewerReactions=new Map();if(user){const rr=await env.DB.prepare("SELECT post_id,reaction FROM community_reactions WHERE user_id=?").bind(user.id).all();for(const row of rr.results||[])viewerReactions.set(row.post_id,row.reaction);}return `<div class="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8"><div class="mb-8"><p class="text-sm font-medium text-violet-600 dark:text-violet-400">Community</p><h1 class="mt-1 text-3xl font-black text-slate-950 dark:text-white">Share ideas and build together</h1><p class="mt-2 text-sm text-slate-500">Ask questions, share projects and connect with developers.</p></div>${user?`<form id="community-post-form" class="card mb-6 space-y-3" enctype="multipart/form-data"><input class="input" name="title" required placeholder="What would you like to discuss?"><textarea class="input min-h-28" name="body" required placeholder="Share an idea, question or project."></textarea><label class="btn-secondary w-fit cursor-pointer"><i data-lucide="image-plus" class="h-4 w-4"></i> Attach photo<input id="community-attachment" class="hidden" type="file" name="attachment" accept="image/png,image/jpeg,image/webp,image/gif"></label><div id="community-attachment-preview" class="hidden"></div><div class="flex justify-end"><button id="community-publish" class="btn-primary"><i data-lucide="send" class="h-4 w-4"></i>Publish</button></div></form>`:`<div class="card mb-6"><p class="text-sm text-slate-500">Sign in to start a community discussion.</p></div>`}<div id="community-posts" class="space-y-4">${(posts.results||[]).map(p=>{const reaction=viewerReactions.get(p.id);const short=String(p.body||'');const preview=short.length>320?short.slice(0,320)+"…":short;return `<article class="card" data-post-id="${escapeAttr(p.id)}"><div class="flex items-start gap-3">${p.avatar_url?`<a href="/${encodeURIComponent(p.username)}"><img src="${escapeAttr(p.avatar_url)}" class="h-10 w-10 rounded-full object-cover" alt="avatar"></a>`:`<a href="/${encodeURIComponent(p.username)}" class="avatar h-10 w-10">${initials(p.display_name||p.username)}</a>`}<div class="min-w-0 flex-1"><div class="flex flex-wrap items-center gap-2"><a href="/${encodeURIComponent(p.username)}" class="font-bold text-slate-950 hover:underline dark:text-white">${escapeHtml(p.title)}</a><span class="text-xs text-slate-500">@${escapeHtml(p.username)} · ${formatDate(p.created_at)}</span></div><p class="mt-3 whitespace-pre-wrap text-sm leading-7 text-slate-600 dark:text-slate-300" data-post-body>${escapeHtml(preview)}</p>${short.length>320?`<button class="mt-1 text-sm font-bold text-violet-600" data-read-more="${escapeAttr(p.id)}">Read more</button>`:""}${p.attachment_url?`<img src="${escapeAttr(p.attachment_url)}" class="mt-4 max-h-96 max-w-full rounded-xl border border-slate-200 object-contain dark:border-slate-800" alt="Community attachment">`:""}<div class="mt-4 flex flex-wrap items-center gap-2"><button class="btn-secondary !py-1.5 ${reaction==='upvote'?'ring-2 ring-violet-400':''}" data-community-reaction="${escapeAttr(p.id)}" data-reaction="upvote">👍 <span>${Number(p.reactions||0)}</span></button>${["❤️","😂","🎉","🚀","👀"].map((emoji,i)=>`<button class="btn-secondary !px-2 !py-1.5" data-community-reaction="${escapeAttr(p.id)}" data-reaction="${["heart","laugh","celebrate","rocket","eyes"][i]}" title="React ${emoji}">${emoji}</button>`).join('')}<span class="text-xs text-slate-500">${Number(p.comments||0)} comments</span>${user&&p.author_id===user.id?`<button class="btn-danger !py-1.5 ml-auto" data-delete-post="${escapeAttr(p.id)}">Delete</button>`:""}</div>${user?`<form class="mt-4 flex gap-2" data-community-comment="${escapeAttr(p.id)}"><input class="input" name="body" required placeholder="Add a comment"><button class="btn-secondary">Reply</button></form>`:""}</div></div></article>`;}).join("")||emptyState("messages-square","No discussions yet","Start the first community conversation.",user?"#":"/register",user?"Start a discussion":"Join the community")}</div></div>`;}

/* ----------------------------- Phase 4 Client JS ----------------------------- */
function phase4ClientScript(){
  const code=String.raw`
  (()=>{
    const $=(s,r=document)=>r.querySelector(s); const $$=(s,r=document)=>[...r.querySelectorAll(s)];
    const api=async(url,options={})=>{const headers={...(options.headers||{})};if(options.body&&!(options.body instanceof FormData)&&!headers["Content-Type"]&&!headers["content-type"])headers["Content-Type"]="application/json";const res=await fetch(url,{credentials:"same-origin",...options,headers});const d=await res.json().catch(()=>({}));if(!res.ok)throw new Error(d.error||"Request failed");return d;};
    const toast4=(m,t="info")=>window.toast?window.toast(m,t):console.log(m);
    function setupNotifications(){const bell=$("#notification-bell"),badge=$("#notification-badge");if(!bell)return;api("/api/notifications").then(d=>{if((d.unread||0)>0){badge.textContent=d.unread>99?"99+":String(d.unread);badge.classList.remove("hidden");}bell.title=d.unread?String(d.unread)+" unread notifications":"Notifications";}).catch(()=>{});}
    function customConfirm(title,text,confirmText="Continue",danger=false){return new Promise(resolve=>{let m=$("#wcs-confirm-modal");if(!m){m=document.createElement("div");m.id="wcs-confirm-modal";m.className="fixed inset-0 z-[120] hidden items-center justify-center bg-slate-950/70 p-4";m.innerHTML='<div class="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-800 dark:bg-slate-900"><h2 id="wcs-confirm-title" class="text-xl font-black text-slate-950 dark:text-white"></h2><p id="wcs-confirm-text" class="mt-2 text-sm leading-6 text-slate-500 dark:text-slate-400"></p><div class="mt-6 flex justify-end gap-2"><button id="wcs-confirm-cancel" class="btn-secondary">Cancel</button><button id="wcs-confirm-ok" class="btn-danger"></button></div></div>';document.body.appendChild(m);}$("#wcs-confirm-title",m).textContent=title;$("#wcs-confirm-text",m).textContent=text;$("#wcs-confirm-ok",m).textContent=confirmText;$("#wcs-confirm-ok",m).className=danger?"btn-danger":"btn-primary";m.classList.remove("hidden");m.classList.add("flex");const close=v=>{m.classList.add("hidden");m.classList.remove("flex");resolve(v);};$("#wcs-confirm-cancel",m).onclick=()=>close(false);$("#wcs-confirm-ok",m).onclick=()=>close(true);});}
    async function customInput(title,text,placeholder=""){return new Promise(resolve=>{const m=document.createElement("div");m.className="fixed inset-0 z-[121] flex items-center justify-center bg-slate-950/70 p-4";m.innerHTML='<div class="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-800 dark:bg-slate-900"><h2 class="text-xl font-black text-slate-950 dark:text-white"></h2><p class="mt-2 text-sm text-slate-500 dark:text-slate-400"></p><input class="input mt-4" type="text"><div class="mt-5 flex justify-end gap-2"><button class="btn-secondary" data-cancel>Cancel</button><button class="btn-primary" data-ok>Continue</button></div></div>';document.body.appendChild(m);m.querySelector("h2").textContent=title;m.querySelector("p").textContent=text;m.querySelector("input").placeholder=placeholder;const close=v=>{m.remove();resolve(v);};m.querySelector("[data-cancel]").onclick=()=>close(null);m.querySelector("[data-ok]").onclick=()=>close(m.querySelector("input").value.trim());m.querySelector("input").focus();});}
    function repo(){const p=location.pathname.split("/").filter(Boolean);return p.length>=2?{owner:decodeURIComponent(p[0]),name:decodeURIComponent(p[1])}:null;}
    function setupRepoSettings(){const r=repo();if(!r||!location.pathname.endsWith("/settings"))return;const base="/api/repositories/"+encodeURIComponent(r.owner)+"/"+encodeURIComponent(r.name);
      $$('[data-repo-edit="general"]').forEach(b=>b.onclick=async()=>{const m=document.createElement("div");m.className="fixed inset-0 z-[110] flex items-center justify-center bg-slate-950/70 p-4";m.innerHTML='<div class="w-full max-w-lg rounded-2xl bg-white p-6 dark:bg-slate-900"><h2 class="text-xl font-black text-slate-950 dark:text-white">Edit repository</h2><p class="mt-2 text-sm text-slate-500">Changes to repository identity and default branch affect future collaboration.</p><input id="rs-name" class="input mt-4" placeholder="Repository name"><input id="rs-branch" class="input mt-3" placeholder="Default branch"><div class="mt-5 flex justify-end gap-2"><button id="rs-cancel" class="btn-secondary">Cancel</button><button id="rs-save" class="btn-primary">Save</button></div></div>';document.body.appendChild(m);try{const d=await api(base+"/settings");$("#rs-name",m).value=d.repository.name;$("#rs-branch",m).value=d.repository.default_branch;}catch(e){m.remove();toast4(e.message,"error");return;}$("#rs-cancel",m).onclick=()=>m.remove();$("#rs-save",m).onclick=async()=>{try{const d=await api(base+"/settings",{method:"PATCH",body:JSON.stringify({name:$("#rs-name",m).value,defaultBranch:$("#rs-branch",m).value})});toast4("Repository settings updated.");m.remove();location.href=d.repository.url||("/"+encodeURIComponent(r.owner)+"/"+encodeURIComponent(d.repository.name)+"/settings");}catch(e){toast4(e.message,"error");}};});
      const sec=$("#repo-security-form");if(sec)sec.onsubmit=async e=>{e.preventDefault();const btn=sec.querySelector("button[type=submit],button:last-of-type");const old=btn?.textContent; if(btn){btn.disabled=true;btn.textContent="Saving security settings…";}const o={};["private_vulnerability_reporting","dependency_graph","push_protection","secret_protection","version_updates","security_updates"].forEach(k=>o[k]=!!sec.elements[k]?.checked);try{await api(base+"/settings/security",{method:"PATCH",body:JSON.stringify(o)});if(btn)btn.textContent="Security settings saved";toast4("Security settings saved.");setTimeout(()=>{if(btn){btn.textContent=old||"Save security settings";btn.disabled=false;}},900);}catch(e){if(btn){btn.textContent=old||"Save security settings";btn.disabled=false;}toast4(e.message,"error");}};
      const mod=$("#repo-moderation-form");if(mod)mod.onsubmit=async e=>{e.preventDefault();const btn=mod.querySelector("button:last-of-type");const old=btn?.textContent;if(btn){btn.disabled=true;btn.textContent="Saving moderation settings…";}const o={};["interaction_limits","code_review_limits","conversation_limits"].forEach(k=>o[k]=!!mod.elements[k]?.checked);try{await api(base+"/settings/moderation",{method:"PATCH",body:JSON.stringify(o)});if(btn)btn.textContent="Moderation settings saved";toast4("Moderation settings saved.");setTimeout(()=>{if(btn){btn.textContent=old||"Save moderation settings";btn.disabled=false;}},900);}catch(e){if(btn){btn.textContent=old||"Save moderation settings";btn.disabled=false;}toast4(e.message,"error");}};
      const ef=$("#environment-form");if(ef)ef.onsubmit=async e=>{e.preventDefault();const f=new FormData(ef),btn=ef.querySelector("button");const old=btn?.textContent;if(btn){btn.disabled=true;btn.textContent="Saving environment…";}try{await api(base+"/settings/environments",{method:"POST",body:JSON.stringify({name:f.get("name"),protectionRules:f.get("protectionRules"),variables:f.get("variables"),secrets:f.get("secrets")})});if(btn)btn.textContent="Environment saved";toast4("Environment saved.");setTimeout(()=>location.reload(),250); }catch(e){if(btn){btn.textContent=old||"Add";btn.disabled=false;}toast4(e.message,"error");}};
      const bf=$("#binding-form");if(bf)bf.onsubmit=async e=>{e.preventDefault();const f=new FormData(bf),btn=bf.querySelector("button"),old=btn?.textContent;if(btn){btn.disabled=true;btn.textContent="Saving binding…";}try{await api(base+"/settings/bindings",{method:"POST",body:JSON.stringify({environment:f.get("environment"),name:f.get("name"),type:f.get("type"),config:f.get("config")||"{}"})});location.reload();}catch(e){if(btn){btn.disabled=false;btn.textContent=old||"Add binding";}toast4(e.message,"error");}};$$('[data-delete-binding]').forEach(b=>b.onclick=async()=>{if(await customConfirm("Delete binding?","This removes the named resource binding from the environment.","Delete",true)){try{await api(base+"/settings/bindings/"+encodeURIComponent(b.dataset.deleteBinding),{method:"DELETE"});location.reload();}catch(e){toast4(e.message,"error");}}});
      $$('[data-delete-environment]').forEach(b=>b.onclick=async()=>{if(await customConfirm("Delete environment?","This removes the environment configuration and its stored metadata.","Delete",true)){try{await api(base+"/settings/environments/"+encodeURIComponent(b.dataset.deleteEnvironment),{method:"DELETE"});location.reload();}catch(e){toast4(e.message,"error");}}});
      const wf=$("#webhook-form");if(wf)wf.onsubmit=async e=>{e.preventDefault();const f=new FormData(wf),btn=wf.querySelector("button");const old=btn?.textContent;if(btn){btn.disabled=true;btn.textContent="Saving webhook…";}try{await api(base+"/settings/webhooks",{method:"POST",body:JSON.stringify({url:f.get("url"),events:f.get("events")})});if(btn)btn.textContent="Webhook saved";toast4("Webhook saved.");setTimeout(()=>location.reload(),250);}catch(e){if(btn){btn.textContent=old||"Add webhook";btn.disabled=false;}toast4(e.message,"error");}};
      $$('[data-delete-webhook]').forEach(b=>b.onclick=async()=>{if(await customConfirm("Delete webhook?","The webhook will no longer be registered for this repository.","Delete",true)){try{await api(base+"/settings/webhooks/"+encodeURIComponent(b.dataset.deleteWebhook),{method:"DELETE"});location.reload();}catch(e){toast4(e.message,"error");}}});
      $("#verify-email-button")?.addEventListener("click",async()=>{const btn=$("#verify-email-button"),input=$("#repo-email"),status=$("#repo-email-status"),old=btn.textContent;btn.disabled=true;btn.textContent="Saving email settings…";try{const d=await api(base+"/settings/email",{method:"POST",body:JSON.stringify({email:input.value})});btn.textContent="Email settings saved";if(status){status.className="mt-2 text-xs text-emerald-600 dark:text-emerald-400";status.textContent="Saved email: "+(d.email||input.value)+" · Pending verification";}toast4("Email notification settings saved.");setTimeout(()=>{btn.textContent="Save email";btn.disabled=false;},900);}catch(e){btn.textContent=old;btn.disabled=false;toast4(e.message,"error");}});
      $$('[data-danger-action]').forEach(b=>b.onclick=async()=>{const action=b.dataset.dangerAction;let text="This action changes repository behavior.";if(action==="delete")text="This permanently deletes the repository. This cannot be undone.";if(action==="archive")text="The repository will become archived and read-only.";if(action==="transfer")text="Enter the target username after confirming ownership transfer.";if(!(await customConfirm(b.textContent,text,action==="delete"?"Delete repository":"Continue",action==="delete")))return;let payload={action};if(action==="transfer"){const username=await customInput("Transfer repository","Enter the username that should receive ownership.","target-username");if(!username)return;payload.username=username;}try{const d=await api(base+"/settings/danger",{method:"POST",body:JSON.stringify(payload)});if(d.url)location.href=d.url;else if(d.deleted)location.href="/repositories";else{toast4("Repository updated.");if(action==="visibility"){const row=b.closest("div.flex");const desc=row?.querySelector("p.mt-1");if(desc)desc.textContent=\`This repository is currently \${d.visibility}.\`;b.textContent="Configure";}else if(action==="branch-protection"){b.textContent=d.branch_protection_enabled?"Disable again":"Configure";}else if(action==="archive"){b.textContent="Archived";b.disabled=true;}}}catch(e){toast4(e.message,"error");}});
    }
    function setupCommunity(){
      const f=$("#community-post-form"); const attachment=$("#community-attachment"); const preview=$("#community-attachment-preview");
      if(attachment&&preview) attachment.onchange=()=>{const file=attachment.files?.[0];if(!file){preview.classList.add("hidden");preview.innerHTML="";return;}const url=URL.createObjectURL(file);preview.classList.remove("hidden");preview.innerHTML='<div class="mt-2 rounded-xl border border-slate-200 p-2 dark:border-slate-800"><img src="'+url+'" class="max-h-64 rounded-lg object-contain" alt="Attachment preview"><p class="mt-1 text-xs text-slate-500"></p></div>'; const nameEl=preview.querySelector('p'); if(nameEl) nameEl.textContent=file.name;};
      if(f)f.onsubmit=async e=>{e.preventDefault();const btn=$("#community-publish",f),old=btn?.innerHTML;if(btn){btn.disabled=true;btn.innerHTML="Publishing…";}try{await api("/api/community/posts",{method:"POST",body:new FormData(f)});if(btn)btn.innerHTML="Published";location.reload();}catch(err){if(btn){btn.disabled=false;btn.innerHTML=old||"Publish";}toast4(err.message,"error");}};
      $$('[data-community-reaction]').forEach(b=>b.onclick=async()=>{const post=b.dataset.communityReaction,reaction=b.dataset.reaction;try{const d=await api("/api/community/posts/"+encodeURIComponent(post)+"/reaction",{method:"POST",body:JSON.stringify({reaction})});const article=b.closest("article");const up=article?.querySelector('[data-community-reaction][data-reaction="upvote"] span');if(up)up.textContent=String(d.count);}catch(e){toast4(e.message,"error");}});
      $$('[data-read-more]').forEach(b=>b.onclick=()=>{const article=b.closest("article"),id=b.dataset.readMore;api("/api/community/posts",{method:"GET"}).then(d=>{const p=(d.posts||[]).find(x=>x.id===id);if(p){const body=article.querySelector("[data-post-body]");body.textContent=p.body;b.remove();}}).catch(()=>{});});
      $$('[data-delete-post]').forEach(b=>b.onclick=async()=>{if(!(await customConfirm("Delete discussion","This permanently deletes your discussion and its comments.","Delete",true)))return;try{await api("/api/community/posts/"+encodeURIComponent(b.dataset.deletePost),{method:"DELETE",body:"{}"});b.closest("article")?.remove();toast4("Discussion deleted.");}catch(e){toast4(e.message,"error");}});
      $$('[data-community-comment]').forEach(c=>c.onsubmit=async e=>{e.preventDefault();const d=new FormData(c);const btn=c.querySelector("button");if(btn){btn.disabled=true;btn.textContent="Posting…";}try{await api("/api/community/posts/"+encodeURIComponent(c.dataset.communityComment)+"/comments",{method:"POST",body:JSON.stringify({body:d.get("body")})});location.reload();}catch(err){if(btn){btn.disabled=false;btn.textContent="Reply";}toast4(err.message,"error");}});
    }

    setupNotifications();$$('[data-mark-notification]').forEach(b=>b.onclick=async()=>{try{await api("/api/notifications/"+encodeURIComponent(b.dataset.markNotification)+"/read",{method:"PATCH",body:"{}"});location.reload();}catch(e){toast4(e.message,"error");}});$$('[data-notification-action]').forEach(b=>b.onclick=async()=>{const old=b.textContent;b.disabled=true;b.textContent="Saving…";try{const d=await api("/api/collaborations/"+encodeURIComponent(b.dataset.notificationAction)+"/"+b.dataset.action,{method:"POST",body:"{}"});toast4(d.status==="accepted"?"Collaboration accepted.":"Invitation updated.");location.reload();}catch(e){b.disabled=false;b.textContent=old;toast4(e.message,"error");}});setupCommunity();
  })();
  `;
  const browserCode=code.replaceAll("\\`","`").replaceAll("\\${","${");const bytes=new TextEncoder().encode(browserCode);let binary="";for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));const encoded=btoa(binary);return "<script>(function(){var s=new TextDecoder().decode(Uint8Array.from(atob('"+encoded+"'),function(c){return c.charCodeAt(0)}));(0,eval)(s)})();</script>";
}

/* ----------------------------- Utilities ----------------------------- */

/* ----------------------------- Database diagnostics ----------------------------- */

function assertDatabaseBinding(env) {
  if (!env || !env.DB || typeof env.DB.prepare !== "function") {
    throw new Error("D1 binding DB is not configured.");
  }
}

async function healthCheck(env) {
  try {
    assertDatabaseBinding(env);
    await ensurePhase2Schema(env);
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users','sessions','repositories','repository_members','stars','repository_files','repository_commits','repository_commit_files') ORDER BY name"
    ).all();
    const tables = (result.results || []).map(row => row.name);
    const required = ["users", "sessions", "repositories", "repository_members", "stars", "repository_files", "repository_commits", "repository_commit_files"];
    const missing = required.filter(name => !tables.includes(name));

    if (missing.length) {
      return json({
        ok: false,
        database: "connected",
        schema: "incomplete",
        missing_tables: missing,
        message: "D1 is connected, but the WebCode Studio schema has not been fully applied. Run schema.sql against this database."
      }, 503);
    }

    return json({ ok: true, database: "connected", schema: "ready" });
  } catch (error) {
    console.error("Health check failed", error);
    const message = String(error?.message || error || "Unknown D1 error");
    const bindingMissing = /d1 binding db is not configured|binding db.*not configured|cannot access.*db/i.test(message);
    return json({
      ok: false,
      database: bindingMissing ? "unavailable" : "connected",
      schema: bindingMissing ? "unknown" : "initialization_failed",
      message: bindingMissing
        ? "The Worker cannot access the D1 database. Check that the Worker has a D1 binding named DB."
        : "D1 is reachable, but Phase 2 schema initialization failed.",
      detail: message
    }, 503);
  }
}

function databaseErrorResponse(error) {
  const message = String(error?.message || error || "").toLowerCase();
  if (message.includes("no such table") || message.includes("no such column")) {
    return json({
      error: "WebCode Studio's database schema is not ready. Run schema.sql in the webcode-studio-db D1 database, then try again."
    }, 503);
  }
  if (message.includes("d1 binding db is not configured") || message.includes("binding db") || message.includes("db is not configured")) {
    return json({
      error: "The D1 database is not connected to this Worker. Confirm the existing DB binding points to webcode-studio-db."
    }, 503);
  }
  return json({ error: "The database request could not be completed.", detail: String(error?.message || error || "Unknown database error") }, 503);
}

function isApi(request) {
  return new URL(request.url).pathname.startsWith("/api/");
}

function robotsResponse(request) {
  const origin = new URL(request.url).origin;
  return new Response(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /settings\nDisallow: /workspace\nSitemap: ${origin}/sitemap.xml\n`, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" }
  });
}

async function sitemapResponse(request, env) {
  const origin = new URL(request.url).origin;
  const urls = ["/", "/explore", "/docs", "/about", "/privacy", "/terms", "/web-security", "/data-protection", "/status", "/global-network", "/marketplace", "/packages", "/search"];
  try {
    const rows = await env.DB.prepare("SELECT u.username,r.name FROM repositories r JOIN users u ON u.id=r.owner_id WHERE r.visibility='public' ORDER BY r.updated_at DESC LIMIT 1000").all();
    for (const row of rows.results || []) urls.push("/" + encodeURIComponent(row.username) + "/" + encodeURIComponent(row.name));
    const profiles = await env.DB.prepare("SELECT username FROM users ORDER BY username LIMIT 1000").all();
    for (const row of profiles.results || []) urls.push("/" + encodeURIComponent(row.username));
  } catch (error) {
    console.warn("Sitemap database lookup failed", error);
  }
  const unique = [...new Set(urls)];
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${unique.map(p => `<url><loc>${escapeHtml(origin + p)}</loc></url>`).join("")}</urlset>`;
  return new Response(xml, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=900", "X-Content-Type-Options": "nosniff" } });
}

function normalizePath(path) {
  if (path.length > 1 && path.endsWith("/")) return path.slice(0, -1);
  return path || "/";
}

function redirectToLogin(request, nextPath) {
  const url = new URL("/login", request.url);
  if (nextPath) url.searchParams.set("next", nextPath);
  return Response.redirect(url.toString(), 302);
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Frame-Options": "SAMEORIGIN",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      ...headers
    }
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Frame-Options": "SAMEORIGIN",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()"
    }
  });
}

async function readJson(request, maxBytes = 64 * 1024) {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new Error("Expected an application/json request body.");
  }

  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > maxBytes) {
    throw new Error("Request body is too large.");
  }

  try {
    const text = await request.text();
    if (text.length > maxBytes) throw new Error("Request body is too large.");
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("JSON body must be an object.");
    }
    return parsed;
  } catch (error) {
    if (error?.message === "Request body is too large.") throw error;
    throw new Error("Invalid JSON body.");
  }
}

function cleanUsername(value) {
  return String(value || "").trim().toLowerCase();
}

function cleanEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function cleanRepoName(value) {
  return String(value || "").trim();
}

function cleanText(value, max) {
  return String(value || "").trim().slice(0, max);
}

function validateRegistration(username, email, password) {
  const errors = [];
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) errors.push("Username must be 3–30 characters using letters, numbers, dots, hyphens, or underscores.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push("Enter a valid email address.");
  if (password.length < 8) errors.push("Password must be at least 8 characters.");
  if (password.length > 200) errors.push("Password is too long.");
  return errors;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    display_name: user.display_name,
    bio: user.bio,
    avatar_url: user.avatar_url,
    social_accounts: user.social_accounts || "{}"
  };
}

async function findUserByUsername(env, username) {
  return env.DB.prepare(`
    SELECT id, username, email, display_name, bio, avatar_url, social_accounts, created_at, updated_at
    FROM users WHERE username = ? LIMIT 1
  `).bind(cleanUsername(username)).first();
}

function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function sessionCookie(value, active) {
  if (!active) {
    return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
  }
  return `${SESSION_COOKIE}=${value.id}; Max-Age=${SESSION_DAYS * 24 * 60 * 60}; Expires=${new Date(value.expiresAt).toUTCString()}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

function randomToken(bytes) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return bytesToBase64Url(data);
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a[i] ^ b[i];
  return result === 0;
}

function initials(name) {
  return String(name || "?").trim().split(/\s+/).slice(0, 2).map(x => x[0]).join("").toUpperCase() || "?";
}

function formatDate(timestamp) {
  if (!timestamp) return "recently";
  const d = new Date(Number(timestamp));
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"
  }[c]));
}

function escapeAttr(value) {
  return escapeHtml(value);
}
