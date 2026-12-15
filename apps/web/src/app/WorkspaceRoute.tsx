import { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { ModeLaunchHost } from "../features/mode-selection/ModeLaunchHost";
import { WorkspaceProvider } from "./WorkspaceProvider";

type WorkspaceRouteState = {
  startNewProject?: boolean;
  openVideoRemake?: boolean;
};

export function WorkspaceRoute() {
  const location = useLocation();
  const navigate = useNavigate();
  const { projectId } = useParams<{ projectId?: string }>();
  const normalizedPath = location.pathname.toLowerCase();
  const state = location.state as WorkspaceRouteState | null;
  const newProjectRouteRef = useRef<string | null>(
    state?.startNewProject === true ? location.pathname : null,
  );
  const openVideoRemake = useRef(state?.openVideoRemake === true);
  const routeStateConsumedRef = useRef(false);
  if (
    newProjectRouteRef.current
    && newProjectRouteRef.current !== location.pathname
  ) {
    newProjectRouteRef.current = null;
  }
  const startWithNewProject = newProjectRouteRef.current !== null;
  const handleProjectCreated = useCallback((createdProjectId: string) => {
    void navigate({ pathname: `/workflow/${encodeURIComponent(createdProjectId)}`, search: openVideoRemake.current ? "?tool=video-remake" : "" }, {
      replace: true,
      state: null,
    });
  }, [navigate]);

  useEffect(() => {
    if (!startWithNewProject || routeStateConsumedRef.current) return;
    routeStateConsumedRef.current = true;
    void navigate({
      pathname: location.pathname,
      search: location.search,
      hash: location.hash,
    }, {
      replace: true,
      state: null,
    });
  }, [
    location.hash,
    location.pathname,
    location.search,
    navigate,
    startWithNewProject,
  ]);

  return (
    <WorkspaceProvider
      startWithNewProject={startWithNewProject}
      projectId={projectId ?? null}
      onProjectCreated={handleProjectCreated}
      restoreActiveWorkflow={normalizedPath.startsWith("/workflow")}
      projectCatalogScope={normalizedPath === "/trash" ? "trashed" : "active"}
    >
      <ModeLaunchHost />
    </WorkspaceProvider>
  );
}
