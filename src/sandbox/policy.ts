// Native adapters fail closed by default until the owner explicitly opts in to supervised host agents.
let hostAgentsEnabled = false;

export function setHostAgentsEnabled(enabled: boolean): void {
  hostAgentsEnabled = enabled === true;
}

export function isHostAgentsEnabled(): boolean {
  return hostAgentsEnabled;
}

export function rejectHostExecution(): void {
  if (hostAgentsEnabled) return;
  throw new Error("Native agent execution is disabled. Use a scoped sandbox mission.");
}
