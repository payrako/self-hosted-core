import { assert } from "../../../shared-kernel/rules";

export type Environment = "sandbox" | "production";
export type Choice = { environment: Environment; version: number };
export type Availability = "available" | "disabled" | "restricted" | "role";
export type Selection = Choice & { production: Availability };
export type Admission = (tenant: string, manager: boolean) => Availability;

export function selection(
  stored: Choice | undefined,
  production: Availability,
): Selection {
  return {
    environment:
      production === "available" && stored?.environment === "production"
        ? "production"
        : "sandbox",
    version: stored?.version ?? 0,
    production,
  };
}

export function switchEnvironment(
  current: Selection,
  request: Choice,
): Selection {
  assert(current.version === request.version, "environment_changed");
  if (request.environment === "production") {
    assert(current.production === "available", "forbidden");
  }
  if (current.environment === request.environment) return current;
  return {
    ...current,
    environment: request.environment,
    version: current.version + 1,
  };
}
