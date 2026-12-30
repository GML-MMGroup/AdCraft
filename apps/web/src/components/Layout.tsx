import "../styles/layout.css";
import { Fragment, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Link, NavLink, Outlet, useLocation, useMatch, useNavigate } from "react-router-dom";
import type { RouteName } from "../types";
import { AssetsIcon, FolderIcon, HomeIcon, TrashIcon, TutorialIcon } from "../icons";
import { useHealth } from "../app/useHealth";
import { WorkflowExecutorContext } from "../app/WorkflowExecutorContext.ts";
import {
  v2AuthoringConflictStore,
  type V2AuthoringConflict,
} from "../api/v2AuthoringConflictStore";
import {
  V2_AUTHORING_CONFLICT_RESOLVED_EVENT,
  type V2AuthoringConflictResolution,
} from "../api/v2AuthoringConflictEvents.ts";
import { useOptionalApp } from "../AppContextValue";
import { useTranslation } from "../i18n/useTranslation";
import { LanguageSwitcher } from "./LanguageSwitcher.tsx";
import { useLocale, localeText } from "../i18n/locale.tsx";

const navItems: Array<{ route: Exclude<RouteName, "api-space">; label: string; icon: ReactNode }> = [
  { route: "home", label: "Home", icon: <HomeIcon /> },
  { route: "projects", label: "Projects", icon: <FolderIcon /> },
  { route: "assets", label: "Assets", icon: <AssetsIcon /> },
  { route: "trash", label: "Trash", icon: <TrashIcon /> },
];

interface LayoutProps {
  children: ReactNode;
  workflowControls?: ReactNode;
}

export function Layout({ children, workflowControls }: LayoutProps) {
  const { locale } = useLocale();
  const labels = locale === "zh-CN" ? localeText.zh : localeText.en;
  const [accountOpen, setAccountOpen] = useState(false);
  const [authoringConflict, setAuthoringConflict] = useState<V2AuthoringConflict | null>(() => v2AuthoringConflictStore.current());
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const { apiOnline, apiMessage, apiConfig, storageWarning } = useHealth();
  const location = useLocation();
  const navigate = useNavigate();
  const isWorkflowRoute = useMatch("/workflow/*") !== null;
  const [codexProject, setCodexProject] = useState(false);
  const showTutorial = useMatch("/api-space") !== null;
  const usesClearGlassRail = ["/", "/projects", "/assets", "/trash"].includes(location.pathname)
    || location.pathname.startsWith("/workflow");

  const configReady = apiConfig !== null && apiConfig.coreMissing.length === 0;
  const badgeState = apiOnline === false
    ? "offline"
    : apiOnline === null
      ? "checking"
      : apiConfig === null
        ? "online"
        : configReady
          ? "online"
          : apiConfig.configured.length > 0
            ? "partial"
            : "unconfigured";
  const noKeyNeeded = isWorkflowRoute && codexProject && badgeState === "unconfigured";
  const badgeLabel = noKeyNeeded
    ? (locale === "zh-CN" ? "使用 Codex · 无需 API 密钥" : "Codex · no API key needed")
    : badgeState === "offline"
    ? (locale === "zh-CN" ? "演示模式" : "Demo mode")
    : badgeState === "checking"
      ? (locale === "zh-CN" ? "检查中" : "Checking")
      : badgeState === "online"
        ? (locale === "zh-CN" ? "API 就绪" : "API ready")
        : badgeState === "partial"
          ? `${locale === "zh-CN" ? "API 配置" : "API config"} ${apiConfig?.configured.length ?? 0}/${(apiConfig?.configured.length ?? 0) + (apiConfig?.coreMissing.length ?? 0)}`
          : (locale === "zh-CN" ? "API 未配置" : "API not configured");
  const badgeTitle = noKeyNeeded ? badgeLabel : apiOnline === false || apiConfig === null
    ? apiMessage
    : [
        apiMessage,
        `已配置能力: ${apiConfig.configured.join(", ") || "无"}`,
        apiConfig.coreMissing.length ? `缺少: ${apiConfig.coreMissing.join(", ")}` : null,
      ].filter(Boolean).join("\n");

  useEffect(() => v2AuthoringConflictStore.subscribe(setAuthoringConflict), []);

  async function resolveConflict(action: "retry" | "discard") {
    if (!authoringConflict) return;
    setResolvingConflict(true);
    try {
      await v2AuthoringConflictStore[action]();
      const resolution: V2AuthoringConflictResolution = {
        target: authoringConflict.target,
        operationPath: authoringConflict.operationPath,
        action,
      };
      window.dispatchEvent(new CustomEvent(V2_AUTHORING_CONFLICT_RESOLVED_EVENT, {
        detail: resolution,
      }));
    } finally {
      setResolvingConflict(false);
    }
  }

  function closeAccountMenu() {
    setAccountOpen(false);
  }

  function signOutDemo() {
    setAccountOpen(false);
    navigate("/");
  }

  return (
    <>
      <PrimaryNavigation clearGlass={usesClearGlassRail} />

      <div
        className={`app-shell${isWorkflowRoute ? " app-shell--workflow" : " app-shell--cosmic"}${location.pathname === "/" ? " app-shell--home" : ""}`}
        id="app"
      >
        <header className="topbar">
          <Link className="brand" to="/" aria-label="AdCraft home" onClick={closeAccountMenu}>
            <picture className="brand-picture">
              <source media={isWorkflowRoute ? "all" : "(max-width: 620px)"} srcSet="/brand/adcraft-icon.webp" />
              <img className="brand-logo" src="/brand/adcraft-logo-wordmark.webp" alt="AdCraft" />
            </picture>
          </Link>
          {isWorkflowRoute && <WorkflowProjectTitle />}
          <div className={`api-chip ${noKeyNeeded ? "is-online is-codex" : badgeState === "online" ? "is-online" : badgeState === "offline" || badgeState === "unconfigured" ? "is-offline" : badgeState === "partial" ? "is-partial" : ""}`} title={badgeTitle}>
            {badgeLabel}
          </div>
          {storageWarning ? (
            <div className="storage-warning" role="alert" title={storageWarning}>
              {storageWarning}
            </div>
          ) : null}
          {authoringConflict ? (
            <div className="authoring-conflict" role="alert">
              <span>{authoringConflict.message} Keep the local draft, then retry or discard it.</span>
              <button type="button" disabled={resolvingConflict} onClick={() => void resolveConflict("retry")}>Retry</button>
              <button type="button" disabled={resolvingConflict} onClick={() => void resolveConflict("discard")}>Discard</button>
            </div>
          ) : null}
          <div className="top-actions">
            {workflowControls}
            <LanguageSwitcher />
            {!isWorkflowRoute && (
              <>
                {showTutorial && (
                  <Link className="ghost-btn" to="/?guide=1" onClick={closeAccountMenu}>
                    <TutorialIcon />
                    <span>{labels.tutorial}</span>
                  </Link>
                )}
                <button
                  className="avatar-btn"
                  aria-label={labels.account.menu}
                  aria-expanded={accountOpen}
                  onClick={() => setAccountOpen((value) => !value)}
                >
                  A
                </button>
                <div className={`account-menu ${accountOpen ? "is-open" : ""}`}>
                  <Link to="/projects" onClick={closeAccountMenu}>{labels.account.allProjects}</Link>
                  <Link to="/assets" onClick={closeAccountMenu}>{labels.account.myAssets}</Link>
                  <Link to="/api-space" onClick={closeAccountMenu}>{labels.account.apiSpace}</Link>
                  <button type="button" onClick={signOutDemo}>{labels.account.signOut}</button>
                </div>
              </>
            )}
          </div>
        </header>

        <main className="main-view" id="view" aria-live="polite" data-route={location.pathname}>
          <WorkflowExecutorContext.Provider value={setCodexProject}>
            {children}
          </WorkflowExecutorContext.Provider>
        </main>
      </div>
    </>
  );
}

function WorkflowProjectTitle() {
  const app = useOptionalApp();
  const t = useTranslation();
  const project = app?.savedProjects.find(item => item.project_id === app.activeProjectId);
  const name = project?.name && project.name !== "Untitled Project" ? project.name : t("Untitled Project");
  return <span className="workflow-project-title" title={name}>{name}</span>;
}

export function LayoutRoute() {
  return (
    <Layout>
      <Outlet />
    </Layout>
  );
}

export function PageHeader({ title, subtitle, editorial = false }: { title: string; subtitle?: string; editorial?: boolean }) {
  return (
    <header className="page-header">
      <h1 className={`page-title${editorial ? " page-title--editorial" : ""}`}>{title}</h1>
      {subtitle ? <p className="page-subtitle">{subtitle}</p> : null}
    </header>
  );
}

export function EmptyState({ text }: { text: string }) {
  return (
    <div className="empty-state">
      <div>
        <div className="mascot" />
        <h3>{text}</h3>
      </div>
    </div>
  );
}

function routePath(route: Exclude<RouteName, "api-space">) {
  if (route === "home") return "/";
  return `/${route}`;
}


export function PrimaryNavigation({ clearGlass = true, placement = "global", assetsItem }: {
  clearGlass?: boolean;
  placement?: "global" | "workflow";
  assetsItem?: ReactNode;
}) {
  const { locale } = useLocale();
  const labels = locale === "zh-CN" ? localeText.zh : localeText.en;
  const navLabels: Record<string, string> = {
    home: labels.home,
    projects: labels.projects,
    assets: labels.assets,
    trash: labels.trash,
  };
  const localizedItems = navItems.map((item) => ({
    ...item,
    label: navLabels[item.route] ?? item.label,
  }));
  return (
<nav className={`floating-rail${placement === "workflow" ? " floating-rail--workflow" : " floating-rail--global"}${clearGlass ? " floating-rail--clear-glass" : ""}`} aria-label="Primary navigation">
        {localizedItems.map((item) => item.route === "assets" && assetsItem ? (
          <Fragment key={item.route}>{assetsItem}</Fragment>
        ) : (
          <NavLink
            key={item.route}
            className={({ isActive }) => `rail-item${clearGlass ? " clear-glass-control" : ""} ${isActive ? "is-active" : ""}`}
            to={routePath(item.route)}
            aria-label={item.label}
            end={item.route === "home"}
          >
            <span className="rail-icon">{item.icon}</span>
            <span className="tooltip">{item.label}</span>
          </NavLink>
        ))}
      </nav>
  );
}
