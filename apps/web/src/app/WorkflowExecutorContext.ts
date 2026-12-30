import { createContext } from "react";

// The canvas already owns the settings read. Its parent header only needs the current mode.
export const WorkflowExecutorContext = createContext<(usesCodex: boolean) => void>(() => {});
