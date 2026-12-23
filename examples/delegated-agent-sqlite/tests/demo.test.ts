import { describe, expect, test } from "bun:test";
import { runDelegatedAgentDemo } from "../src/demo.js";

describe("delegated AI agent authority demo (in-process SQLite)", () => {
	test("enforces scope, non-amplification, live permission loss, revocation, and sealed receipt recovery", async () => {
		const result = await runDelegatedAgentDemo({ silent: true });

		expect(result.grantId.length).toBeGreaterThan(0);
		expect(result.allowedEditStatus).toBe("committed");
		expect(result.afterAllowedEditTitle).toBe("Q4 Roadmap (edited by agent)");
		expect(result.afterAllowedEditVersion).toBe("2");
		expect(result.outOfScopeRefusedCode).toBe("REFUSED");
		expect(result.escalationRefusedReason).toBe("widening");
		expect(result.grantStatusAfterLiveRoleLoss).toBe("active");
		expect(result.afterLiveRoleLossRefusedCode).toBe("REFUSED");
		expect(result.recoveredAfterLiveRoleLossStatus).toBe("receipt");
		expect(result.revokedGrantCount).toBe(1);
		expect(result.afterGrantRevocationRefusedCode).toBe("REFUSED");
		expect(result.replayStatus).toBe("replayed");
		expect(result.recoveredStatus).toBe("receipt");
		expect(result.finalRoadmapTitle).toBe("Q4 Roadmap (edited by agent)");
		expect(result.finalRoadmapVersion).toBe("2");
		expect(result.finalSecretsTitle).toBe("Board Compensation");
		expect(result.finalSecretsVersion).toBe("1");
	});
});
