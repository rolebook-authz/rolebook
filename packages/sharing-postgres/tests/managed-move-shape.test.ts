/**
 * RA-20 (core.recursive-ancestry/1): managed move binds each parent with no ancestors, so it
 * refuses a recursive parent type and a recursive child type. The PostgreSQL twin of
 * packages/sharing-sqlite/tests/managed-move-shape.test.ts. `defineSharing()` refuses both shapes
 * first (CS-7); this tests the adapter's own guard, which `authorize` demands with the unchanged
 * message "Managed move requires a root parent and immediate leaf child". It needs no database.
 */
import { expect, test } from "bun:test";
import type { ResourceDefinition } from "@rolebook/core";
import { managedMovePolicyShape } from "../src/managed-move.js";

type Resources = Record<string, ResourceDefinition>;

const flat: Resources = {
	workspace: { actions: ["read", "move_in", "move_out"] },
	document: { parent: "workspace", actions: ["read", "move"] },
};

test("an unflagged root parent with an immediate leaf child is unchanged", () => {
	expect(managedMovePolicyShape(flat, "workspace", "document")).toBe(true);
});

test("a recursive parent type is refused", () => {
	const resources = { ...flat, workspace: { ...flat.workspace, recursive: true } } as Resources;
	expect(managedMovePolicyShape(resources, "workspace", "document")).toBe(false);
});

test("a recursive child type is refused", () => {
	const resources = { ...flat, document: { ...flat.document, recursive: true } } as Resources;
	expect(managedMovePolicyShape(resources, "workspace", "document")).toBe(false);
});

test("both recursive is refused", () => {
	const resources = {
		workspace: { ...flat.workspace, recursive: true },
		document: { ...flat.document, recursive: true },
	} as Resources;
	expect(managedMovePolicyShape(resources, "workspace", "document")).toBe(false);
});

test("a recursive type elsewhere in the policy does not change the answer", () => {
	const resources: Resources = {
		...flat,
		folder: { parent: "workspace", actions: ["read"], recursive: true },
	};
	expect(managedMovePolicyShape(resources, "workspace", "document")).toBe(true);
});

test("the existing conjuncts still refuse", () => {
	const nested: Resources = {
		organization: { actions: ["read"] },
		workspace: { parent: "organization", actions: ["move_in"] },
		document: { parent: "workspace", actions: ["move"] },
		comment: { parent: "document", actions: ["read"] },
	};
	// A parent that is not a root.
	expect(managedMovePolicyShape(nested, "workspace", "document")).toBe(false);
	// A child that is not the parent's immediate child.
	expect(managedMovePolicyShape(nested, "organization", "document")).toBe(false);
	// A child that is not a leaf.
	expect(managedMovePolicyShape(nested, "organization", "workspace")).toBe(false);
	// Undeclared types.
	expect(managedMovePolicyShape(flat, "ghost", "document")).toBe(false);
	expect(managedMovePolicyShape(flat, "workspace", "ghost")).toBe(false);
});
