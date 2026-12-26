/**
 * Isolate every test from the developer's live host and checkout policy files.
 *
 * Per test FILE: vitest re-runs `setupFiles` in each file's worker, so the
 * redirect is in place before any suite imports the policy loader.
 */
import { redirectPolicyIsolation } from "./fixtures/policy-isolation";

redirectPolicyIsolation();
