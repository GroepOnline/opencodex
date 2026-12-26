export const FAMILIES = ["opus", "fable", "sonnet", "haiku"] as const;
export type Family = (typeof FAMILIES)[number];

export interface Assignment {
  family: Family;
  alias: string;
}

export interface DesktopProfile {
  version: 1;
  assignments: Record<string, Assignment>;
  defaults: Record<Family, string | null>;
  /** Written by the apply route; mirrors OcxClaudeDesktopProfile so a round-trip keeps them. */
  appliedFingerprint?: string;
  appliedAt?: string;
}

export interface DesktopModel {
  route: string;
  label: string;
  available: boolean;
  contextWindow?: number;
  effortSupported?: boolean;
  supports1m?: boolean;
  assignment: Assignment;
}

export interface DesktopStatus {
  applied: boolean;
  appliedAt: string | null;
  stale: boolean;
  /**
   * Whether Desktop's _meta.json appliedId actually points at our profile.
   * Desktop serves only that one, so false means it is ignoring us even when
   * `applied` (our saved fingerprint) says otherwise. null = undeterminable.
   */
  activeProfile?: boolean | null;
  health: {
    lastRequestAt: string | null;
    requestCount: number;
    errorCount: number;
  };
}

export interface DesktopResponse {
  profile: DesktopProfile;
  models: DesktopModel[];
  rendered: unknown[];
  port: number;
}
