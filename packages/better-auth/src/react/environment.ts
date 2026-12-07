/**
 * Internal, not a package export: the globals the provider's scope controller listens to. The
 * default is `globalThis`; the package's own tests supply isolated targets through this context.
 */
import { createContext } from "react";
import type { ScopeEnvironment } from "../client/controller.js";

export const ScopeEnvironmentContext = createContext<ScopeEnvironment | undefined>(undefined);
