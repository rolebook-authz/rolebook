import { expect, test } from "bun:test";
import type { DelegatedAttemptHandle } from "@rolebook/sharing";

interface Attempt {
	run(
		subject: "A" | "B",
		changed?: boolean,
		token?: DelegatedAttemptHandle,
	): Promise<{ status: string; receipt: unknown }>;
	voidA(): Promise<void>;
	direct(): Promise<void>;
	damage(kind: "orphan" | "void" | "disagree"): Promise<void>;
}

export function publicWriteJournalCases(create: () => Promise<Attempt>) {
	test("public write preserves a void before and after a different subject commits the protected slot", async () => {
		const a = await create();
		await a.voidA();
		await expect(a.run("A")).rejects.toMatchObject({ code: "OUTCOME_VOID" });
		await expect(a.run("A", true)).rejects.toMatchObject({ code: "CONFLICT" });
		const first = await a.run("B");
		expect(first.status).toBe("committed");
		expect(await a.run("B")).toMatchObject({ status: "replayed", receipt: first.receipt });
		await expect(a.run("A")).rejects.toMatchObject({ code: "OUTCOME_VOID" });
		await expect(a.run("A", true)).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(a.run("B", true)).rejects.toMatchObject({ code: "CONFLICT" });
	});
	test("public write refuses direct slots and orphaned or inconsistent delegated pairs", async () => {
		const direct = await create();
		await direct.direct();
		await expect(direct.run("B")).rejects.toMatchObject({ code: "CONFLICT" });
		for (const kind of ["orphan", "void", "disagree"] as const) {
			const a = await create();
			await a.run("B");
			await a.damage(kind);
			await expect(a.run("B")).rejects.toMatchObject({ code: "UNAVAILABLE" });
			if (kind === "orphan")
				await expect(a.run("B", true)).rejects.toMatchObject({ code: "UNAVAILABLE" });
		}
	});
}
