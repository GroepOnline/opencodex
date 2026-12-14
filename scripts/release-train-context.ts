export const RELEASE_TRAIN_WORKFLOW_REF =
  "GroepOnline/opencodex/.github/workflows/release-train.yml@refs/heads/main";

export function isReleaseTrainWorkflowContext(env: NodeJS.ProcessEnv): boolean {
  return (
    env.GITHUB_ACTIONS === "true" &&
    env.GITHUB_REPOSITORY === "GroepOnline/opencodex" &&
    env.GITHUB_REF === "refs/heads/main" &&
    ["push", "schedule", "workflow_dispatch"].includes(
      env.GITHUB_EVENT_NAME ?? "",
    ) &&
    /^\d+$/.test(env.GITHUB_RUN_ID ?? "") &&
    env.GITHUB_WORKFLOW_REF === RELEASE_TRAIN_WORKFLOW_REF
  );
}
