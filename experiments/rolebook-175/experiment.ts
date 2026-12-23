import { join } from "node:path";
import type { Experiment } from "../reproducer";

export const STRICT_POINT: Experiment = {
	ticket: "ROLEBOOK-175",
	patch: join(import.meta.dir, "strict-point.patch"),
	adds: "src/internal/strict-policy.ts",
	names:
		/compileStrictPolicy|createStrictPointAuthorizer|StrictPoint|StrictCompile|StrictFactValidator|StrictRefusal|strict-policy|FACTS_INVALID|evaluateOneShotPoint|CapturedPointRequest|beforeRules|validateCaptured/,
	suite: "tests/v4-strict-policy.test.ts",
	tests: join(import.meta.dir, "strict-policy.tests.txt"),
};
