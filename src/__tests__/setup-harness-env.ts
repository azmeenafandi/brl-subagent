/**
 * Issue #631: strip the harness control channel before any test file loads.
 *
 * Per test file: vitest re-runs `setupFiles` in each file's worker, so no
 * module cache and no `vi.resetModules()` can defeat it. The contract lives in
 * `fixtures/harness-env-isolation.ts`.
 */
import { stripHarnessEnv } from "./fixtures/harness-env-isolation";

stripHarnessEnv();
