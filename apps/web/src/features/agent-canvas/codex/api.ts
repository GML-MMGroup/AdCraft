import { agentCanvasApi } from "../../../api/agentCanvasApi.ts";

export const getCodexProject: typeof agentCanvasApi.getCodexProject =
  (...args) => agentCanvasApi.getCodexProject(...args);
export const getCodexBrief: typeof agentCanvasApi.getCodexBrief =
  (...args) => agentCanvasApi.getCodexBrief(...args);
export const getCodexTask: typeof agentCanvasApi.getCodexTask =
  (...args) => agentCanvasApi.getCodexTask(...args);
export const cancelCodexTask: typeof agentCanvasApi.cancelCodexTask =
  (...args) => agentCanvasApi.cancelCodexTask(...args);
export const setNodeExecutor: typeof agentCanvasApi.setNodeExecutor =
  (...args) => agentCanvasApi.setNodeExecutor(...args);
export const getNodeVersions: typeof agentCanvasApi.getNodeVersions =
  (...args) => agentCanvasApi.getNodeVersions(...args);
export const restoreNodeVersion: typeof agentCanvasApi.restoreNodeVersion =
  (...args) => agentCanvasApi.restoreNodeVersion(...args);
export const getFilm: typeof agentCanvasApi.getFilm =
  (...args) => agentCanvasApi.getFilm(...args);
export const assembleFilm: typeof agentCanvasApi.assembleFilm =
  (...args) => agentCanvasApi.assembleFilm(...args);
