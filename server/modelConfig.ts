export const DEFAULT_MODEL = "gemini-3.5-flash-lite";

const SECRET_PLACEHOLDER_PATTERN = /_AISTUDIO_SECRET_/i;
const LIKELY_CREDENTIAL_PATTERN = /^(AIza|AQ\.|sk-|ya29\.|ghp_|gho_)/i;
const VALID_GEMINI_MODEL_PATTERN =
  /^(?:models\/)?(?:gemini|learnlm|gemma|imagen|veo|lyria)-[a-z0-9][a-z0-9._-]{0,60}$/;

let warnedEnvModel = false;

export function isSecretPlaceholder(value: unknown): boolean {
  return typeof value === "string" && SECRET_PLACEHOLDER_PATTERN.test(value);
}

export function isLikelyCredential(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (LIKELY_CREDENTIAL_PATTERN.test(trimmed)) return true;
  // Reject very long opaque mixed-case strings with no model prefix
  if (trimmed.length >= 32 && !VALID_GEMINI_MODEL_PATTERN.test(trimmed)) return true;
  return false;
}

export function validateModelName(value: unknown): {
  valid: boolean;
  model: string | null;
  error: string | null;
} {
  if (typeof value !== "string") {
    return {
      valid: false,
      model: null,
      error: "Model name must be a non-empty string.",
    };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return {
      valid: false,
      model: null,
      error: "Model name cannot be empty.",
    };
  }
  if (isSecretPlaceholder(trimmed)) {
    return {
      valid: false,
      model: null,
      error:
        "Invalid Gemini model configuration: received an AI Studio secret placeholder (_AISTUDIO_SECRET_) instead of a literal model name. Remove GEMINI_MODEL from Secrets or set a literal model ID such as 'gemini-3.5-flash-lite'.",
    };
  }
  if (isLikelyCredential(trimmed)) {
    return {
      valid: false,
      model: null,
      error:
        "Invalid Gemini model configuration: GEMINI_MODEL appears to contain a credential or non-model value instead of a literal model ID such as 'gemini-3.5-flash-lite'.",
    };
  }
  if (!VALID_GEMINI_MODEL_PATTERN.test(trimmed)) {
    return {
      valid: false,
      model: null,
      error: `Invalid Gemini model name format. Use a literal Gemini model ID such as '${DEFAULT_MODEL}'.`,
    };
  }
  return { valid: true, model: trimmed, error: null };
}

/**
 * Resolves the server-side default model from GEMINI_MODEL or DEFAULT_MODEL.
 * Never returns or logs an AI Studio secret placeholder (_AISTUDIO_SECRET_...)
 * or an accidentally misbound credential value; safely resolves to DEFAULT_MODEL.
 */
export function getSafeEnvModel(): string {
  const rawEnv = (process.env.GEMINI_MODEL || "").trim();
  if (!rawEnv) return DEFAULT_MODEL;
  if (isSecretPlaceholder(rawEnv) || isLikelyCredential(rawEnv)) {
    if (!warnedEnvModel) {
      warnedEnvModel = true;
      console.warn(
        `[Z-Operator] GEMINI_MODEL does not contain a valid literal model ID (secret placeholder or credential detected). Safely ignoring it and using literal '${DEFAULT_MODEL}'.`
      );
    }
    return DEFAULT_MODEL;
  }
  const check = validateModelName(rawEnv);
  if (!check.valid || !check.model) {
    if (!warnedEnvModel) {
      warnedEnvModel = true;
      console.warn(
        `[Z-Operator] GEMINI_MODEL has an invalid format and will be ignored in favor of literal model '${DEFAULT_MODEL}'.`
      );
    }
    return DEFAULT_MODEL;
  }
  return check.model;
}

export function getEnvModelDiagnostics(): {
  gemini_model_env_set: boolean;
  gemini_model_env_is_secret_placeholder: boolean;
  gemini_model_env_invalid_or_credential: boolean;
  resolved_default_model: string;
} {
  const rawEnv = (process.env.GEMINI_MODEL || "").trim();
  const isPlaceholder = isSecretPlaceholder(rawEnv);
  const invalidOrCred =
    Boolean(rawEnv) && (isPlaceholder || isLikelyCredential(rawEnv) || !validateModelName(rawEnv).valid);
  return {
    gemini_model_env_set: Boolean(rawEnv),
    gemini_model_env_is_secret_placeholder: isPlaceholder,
    gemini_model_env_invalid_or_credential: invalidOrCred,
    resolved_default_model: getSafeEnvModel(),
  };
}

export const DEFAULT_TASK_TIMEOUT_MS = 600_000; // 10 minutes
export const MIN_TASK_TIMEOUT_MS = 30_000; // 30 seconds
export const MAX_TASK_TIMEOUT_MS = 3_600_000; // 60 minutes

export function clampTaskTimeoutMs(value: number): number {
  return Math.min(Math.max(Math.round(value), MIN_TASK_TIMEOUT_MS), MAX_TASK_TIMEOUT_MS);
}

/**
 * Reads TASK_TIMEOUT_MS from the server environment, defaulting to 600000 ms (10 minutes).
 */
export function getEnvTaskTimeoutMs(): number {
  const raw = (process.env.TASK_TIMEOUT_MS || "").trim();
  if (!raw) return DEFAULT_TASK_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TASK_TIMEOUT_MS;
  }
  return clampTaskTimeoutMs(parsed);
}

/**
 * Resolves the effective task timeout.
 * If TASK_TIMEOUT_MS is explicitly set on the server, it overrides saved defaults
 * so environment-level configuration takes effect immediately.
 */
export function resolveEffectiveTaskTimeoutMs(settings?: {
  task_timeout_ms?: number | null;
}): number {
  const rawEnv = (process.env.TASK_TIMEOUT_MS || "").trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (Number.isFinite(parsed) && parsed > 0) {
      return clampTaskTimeoutMs(parsed);
    }
  }
  if (typeof settings?.task_timeout_ms === "number" && Number.isFinite(settings.task_timeout_ms) && settings.task_timeout_ms > 0) {
    return clampTaskTimeoutMs(settings.task_timeout_ms);
  }
  return DEFAULT_TASK_TIMEOUT_MS;
}

export function getTaskTimeoutDiagnostics(): {
  task_timeout_env_set: boolean;
  default_task_timeout_ms: number;
  effective_env_task_timeout_ms: number;
} {
  const rawEnv = (process.env.TASK_TIMEOUT_MS || "").trim();
  const parsed = Number(rawEnv);
  const envSet = Boolean(rawEnv) && Number.isFinite(parsed) && parsed > 0;
  return {
    task_timeout_env_set: envSet,
    default_task_timeout_ms: DEFAULT_TASK_TIMEOUT_MS,
    effective_env_task_timeout_ms: getEnvTaskTimeoutMs(),
  };
}

export function formatTimeoutLabel(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  if (totalSec % 60 === 0) {
    return `${totalSec}s / ${totalSec / 60}m`;
  }
  return `${totalSec}s`;
}
