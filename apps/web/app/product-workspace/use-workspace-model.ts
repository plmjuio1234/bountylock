import { useWorkspaceState } from "./use-workspace-state";
import { createAuthActions } from "./auth-actions";
import { createTransactionsActions } from "./transactions-actions";
import { createProjectsActions } from "./projects-actions";
import { createReportsActions } from "./reports-actions";

export function useWorkspaceModel(identityRef: { current: string | null }) {
  const state = useWorkspaceState({ identityRef });
  const transactions = createTransactionsActions(state);
  const auth = createAuthActions(state);
  const projects = createProjectsActions({ ...state, ...transactions });
  const reports = createReportsActions(state);
  return { ...state, ...transactions, ...auth, ...projects, ...reports };
}
export type WorkspaceModel = ReturnType<typeof useWorkspaceModel>;
