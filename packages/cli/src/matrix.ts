import type { PolicyRule, RolebookPolicy } from "@rolebook/core";
import { CliError } from "./io.js";
import { MAX_FILE_BYTES, MAX_JSON_NODES } from "./json-file.js";
import { safeJson } from "./safe.js";
import { isPlain } from "./test-suite.js";

export const MATRIX_FORMAT = "rolebook-role-matrix";
export const MATRIX_DIFF_FORMAT = "rolebook-role-matrix-diff";
/** The most role and permission pairs one matrix holds. */
export const MAX_MATRIX_CELLS = 16_384;

export type MatrixEffect = "allow" | "conditional" | "deny" | "none" | "out_of_scope";
export const EFFECTS: readonly MatrixEffect[] = [
	"allow",
	"conditional",
	"deny",
	"none",
	"out_of_scope",
];

export interface RolePermissionMatrixCell {
	readonly effect: MatrixEffect;
	readonly hasConditions: boolean;
	readonly hasFieldRestrictions: boolean;
	readonly allowFields: readonly string[];
	readonly denyFields: readonly string[];
}

export interface RolePermissionMatrix {
	readonly format: typeof MATRIX_FORMAT;
	readonly version: 1;
	readonly policyVersion?: string;
	readonly roles: readonly { readonly role: string; readonly scope: string }[];
	readonly permissions: readonly string[];
	readonly cells: Readonly<Record<string, Readonly<Record<string, RolePermissionMatrixCell>>>>;
}

/**
 * A deny field pattern that denies every field of the resource: one whose first segment that is
 * not `*` is `**`, or that has only `*` segments. Core applies a field-restricted deny to a
 * resource-wide request through overlap, and such a pattern overlaps every path.
 */
export function isUniversalDenyFieldPattern(pattern: string): boolean {
	const firstNonStar = pattern.split(".").find((segment) => segment !== "*");
	return firstNonStar === undefined || firstNonStar === "**";
}

function tooLarge(detail: string): CliError {
	return new CliError("MATRIX_TOO_LARGE", `The matrix is too large: ${detail}`);
}

interface EffectiveRule extends PolicyRule {
	readonly resourceType: string;
	readonly action: string;
}

/**
 * Each role's effective rules: inherited rules first, in `inherits` order, then its own, with an
 * inherited rule counted once however many paths lead to it. A rule is identified by its declaring
 * role and its index there, as Core identifies it.
 */
export function effectiveRules(
	policy: RolebookPolicy,
): ReadonlyMap<string, readonly EffectiveRule[]> {
	const closures = new Map<string, Map<string, EffectiveRule>>();
	const closure = (role: string): Map<string, EffectiveRule> => {
		const cached = closures.get(role);
		if (cached !== undefined) return cached;
		const definition = policy.roles[role] as NonNullable<RolebookPolicy["roles"][string]>;
		const rules = new Map<string, EffectiveRule>();
		for (const parent of definition.inherits ?? []) {
			for (const [id, rule] of closure(parent)) rules.set(id, rule);
		}
		definition.rules.forEach((rule, index) => {
			const [resourceType, action] = rule.permission.split(":") as [string, string];
			rules.set(`${role}:${index}`, { ...rule, resourceType, action });
		});
		closures.set(role, rules);
		return rules;
	};
	return new Map(Object.keys(policy.roles).map((role) => [role, [...closure(role).values()]]));
}

function withinScope(policy: RolebookPolicy, resourceType: string, scope: string): boolean {
	let current: string | undefined = resourceType;
	while (current !== undefined) {
		if (current === scope) return true;
		current = policy.resources[current]?.parent;
	}
	return false;
}

const OUT_OF_SCOPE: RolePermissionMatrixCell = Object.freeze({
	effect: "out_of_scope",
	hasConditions: false,
	hasFieldRestrictions: false,
	allowFields: Object.freeze([]),
	denyFields: Object.freeze([]),
});

function sortedUnique(values: readonly string[]): string[] {
	return [...new Set(values)].sort();
}

function cellOf(rules: readonly EffectiveRule[]): RolePermissionMatrixCell {
	const allows = rules.filter((rule) => rule.effect === "allow");
	const denies = rules.filter((rule) => rule.effect === "deny");
	const deny = denies.some(
		(rule) =>
			rule.where === undefined &&
			(rule.fields === undefined || rule.fields.some(isUniversalDenyFieldPattern)),
	);
	const allow =
		denies.length === 0 &&
		allows.some((rule) => rule.where === undefined && rule.fields === undefined);
	return {
		effect: deny ? "deny" : allow ? "allow" : allows.length > 0 ? "conditional" : "none",
		hasConditions: rules.some((rule) => rule.where !== undefined),
		hasFieldRestrictions: rules.some((rule) => rule.fields !== undefined),
		allowFields: sortedUnique(allows.flatMap((rule) => rule.fields ?? [])),
		denyFields: sortedUnique(denies.flatMap((rule) => rule.fields ?? [])),
	};
}

function utf8Length(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** The matrix as the bytes `--json` writes and `--snapshot` reads back. */
export function matrixText(matrix: unknown): string {
	return `${safeJson(matrix, 2)}\n`;
}

/**
 * Builds the role by permission matrix of a defined policy. Its size is bounded before it is built
 * and while it is built, so a matrix that the CLI could not read back as a snapshot (more than
 * 16,384 cells, 100,000 JSON values or 4 MiB) is refused, never written.
 */
export function buildMatrix(policy: RolebookPolicy): RolePermissionMatrix {
	const roleNames = Object.keys(policy.roles).sort();
	const permissions = Object.entries(policy.resources)
		.flatMap(([type, definition]) => definition.actions.map((action) => `${type}:${action}`))
		.sort();
	if (roleNames.length * permissions.length > MAX_MATRIX_CELLS) {
		throw tooLarge(
			`${roleNames.length} roles × ${permissions.length} permissions is more than 16,384 cells`,
		);
	}
	const version = policy.version;
	let nodes =
		1 +
		1 +
		1 +
		(version === undefined ? 0 : 1) +
		1 +
		roleNames.length * 3 +
		1 +
		permissions.length +
		1 +
		roleNames.length;
	// A lower bound on the bytes written: every field name, quoted, once per cell that lists it.
	let bytes = 0;
	const rules = effectiveRules(policy);
	const cells: Record<string, Record<string, RolePermissionMatrixCell>> = {};
	for (const role of roleNames) {
		const scope = (policy.roles[role] as { scope: string }).scope;
		const own = rules.get(role) as readonly EffectiveRule[];
		const row: Record<string, RolePermissionMatrixCell> = {};
		for (const permission of permissions) {
			const [type, action] = permission.split(":") as [string, string];
			const cell = withinScope(policy, type, scope)
				? cellOf(
						own.filter(
							(rule) =>
								rule.resourceType === type && (rule.action === "*" || rule.action === action),
						),
					)
				: OUT_OF_SCOPE;
			nodes += 6 + cell.allowFields.length + cell.denyFields.length;
			if (nodes > MAX_JSON_NODES) throw tooLarge("it would hold more than 100,000 JSON values");
			for (const field of [...cell.allowFields, ...cell.denyFields]) bytes += utf8Length(field) + 2;
			if (bytes > MAX_FILE_BYTES) throw tooLarge("it would be larger than 4 MiB");
			row[permission] = cell;
		}
		cells[role] = row;
	}
	const matrix: RolePermissionMatrix = {
		format: MATRIX_FORMAT,
		version: 1,
		...(version === undefined ? {} : { policyVersion: version }),
		roles: roleNames.map((role) => ({
			role,
			scope: (policy.roles[role] as { scope: string }).scope,
		})),
		permissions,
		cells,
	};
	if (utf8Length(matrixText(matrix)) > MAX_FILE_BYTES)
		throw tooLarge("it would be larger than 4 MiB");
	return matrix;
}

function snapshotError(path: string, detail: string): CliError {
	return new CliError("SNAPSHOT_INVALID", `${path} is not a role matrix snapshot: ${detail}`);
}

/** Compares keys with a small fixed shape: the work is the product of the two lengths. */
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && own.every((key) => keys.includes(key));
}

/** Whether `key` is an own enumerable property: never an inherited one, whatever its name. */
function hasOwnKey(value: Record<string, unknown>, key: string): boolean {
	return Object.prototype.propertyIsEnumerable.call(value, key);
}

function ascendingStrings(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.every(
			(item, index) =>
				typeof item === "string" && (index === 0 || (value[index - 1] as string) < item),
		)
	);
}

function validCell(value: unknown): value is RolePermissionMatrixCell {
	return (
		isPlain(value) &&
		exactKeys(value, [
			"effect",
			"hasConditions",
			"hasFieldRestrictions",
			"allowFields",
			"denyFields",
		]) &&
		EFFECTS.includes(value.effect as MatrixEffect) &&
		typeof value.hasConditions === "boolean" &&
		typeof value.hasFieldRestrictions === "boolean" &&
		ascendingStrings(value.allowFields) &&
		ascendingStrings(value.denyFields)
	);
}

/**
 * Checks a parsed snapshot against the pinned matrix shape: exact keys at every level, roles and
 * permissions sorted and unique, and one well-formed cell for every role and permission pair.
 */
export function validateSnapshot(
	root: Record<string, unknown>,
	versionToken: string | undefined,
	path: string,
): RolePermissionMatrix {
	const keys = ["format", "version", "roles", "permissions", "cells"];
	const hasVersion = Object.hasOwn(root, "policyVersion");
	if (!exactKeys(root, hasVersion ? [...keys, "policyVersion"] : keys)) {
		throw snapshotError(path, `it has exactly ${keys.join(", ")} and an optional policyVersion`);
	}
	if (root.format !== MATRIX_FORMAT) throw snapshotError(path, `format is not ${MATRIX_FORMAT}`);
	if (root.version !== 1 || versionToken !== "1") throw snapshotError(path, "version is not 1");
	if (hasVersion && (typeof root.policyVersion !== "string" || root.policyVersion.length === 0)) {
		throw snapshotError(path, "policyVersion is not a string");
	}
	const roles = root.roles;
	if (
		!Array.isArray(roles) ||
		!roles.every(
			(entry: unknown) =>
				isPlain(entry) &&
				exactKeys(entry, ["role", "scope"]) &&
				typeof entry.role === "string" &&
				typeof entry.scope === "string",
		) ||
		!ascendingStrings(roles.map((entry: { role: string }) => entry.role))
	) {
		throw snapshotError(path, "roles must be { role, scope } entries sorted by role, each once");
	}
	if (!ascendingStrings(root.permissions)) {
		throw snapshotError(path, "permissions must be strings, sorted, each once");
	}
	const permissions = root.permissions;
	if (roles.length * permissions.length > MAX_MATRIX_CELLS) {
		throw snapshotError(
			path,
			`${roles.length} roles × ${permissions.length} permissions is more than ${MAX_MATRIX_CELLS.toLocaleString("en-US")} cells`,
		);
	}
	const cells = root.cells;
	const names = roles.map((entry: { role: string }) => entry.role);
	// Roles and permissions are already known to be unique, so an object with as many keys as there
	// are names, and every name among them, has exactly those keys. That takes one probe per name;
	// `exactKeys` would scan the whole list for each key.
	if (
		!isPlain(cells) ||
		Object.keys(cells).length !== names.length ||
		!names.every((role) => {
			if (!hasOwnKey(cells, role)) return false;
			const row = cells[role];
			return (
				isPlain(row) &&
				Object.keys(row).length === permissions.length &&
				permissions.every((permission) => hasOwnKey(row, permission) && validCell(row[permission]))
			);
		})
	) {
		throw snapshotError(path, "cells must hold one valid cell for every role and permission");
	}
	return root as unknown as RolePermissionMatrix;
}

export interface CellChange {
	readonly role: string;
	readonly permission: string;
	readonly from: RolePermissionMatrixCell;
	readonly to: RolePermissionMatrixCell;
}

export interface MatrixDiff {
	readonly format: typeof MATRIX_DIFF_FORMAT;
	readonly version: 1;
	readonly identical: boolean;
	readonly policyVersionChange?: { readonly from?: string; readonly to?: string };
	readonly addedRoles: readonly { readonly role: string; readonly scope: string }[];
	readonly removedRoles: readonly { readonly role: string; readonly scope: string }[];
	readonly addedPermissions: readonly string[];
	readonly removedPermissions: readonly string[];
	readonly changedCells: readonly CellChange[];
}

function roleKey(entry: { readonly role: string; readonly scope: string }): string {
	return JSON.stringify([entry.role, entry.scope]);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index]);
}

function sameCell(a: RolePermissionMatrixCell, b: RolePermissionMatrixCell): boolean {
	return (
		a.effect === b.effect &&
		a.hasConditions === b.hasConditions &&
		a.hasFieldRestrictions === b.hasFieldRestrictions &&
		sameList(a.allowFields, b.allowFields) &&
		sameList(a.denyFields, b.denyFields)
	);
}

/**
 * Compares the structure of two matrices: roles (with their scopes), permissions and cells. A role
 * whose scope changed is removed and added. The policy version label is reported, but a matrix
 * that differs only there is identical.
 */
export function diffMatrices(from: RolePermissionMatrix, to: RolePermissionMatrix): MatrixDiff {
	const fromRoles = new Set(from.roles.map(roleKey));
	const toRoles = new Set(to.roles.map(roleKey));
	const fromPermissions = new Set(from.permissions);
	const toPermissions = new Set(to.permissions);
	const addedRoles = to.roles.filter((entry) => !fromRoles.has(roleKey(entry)));
	const removedRoles = from.roles.filter((entry) => !toRoles.has(roleKey(entry)));
	const addedPermissions = to.permissions.filter((name) => !fromPermissions.has(name));
	const removedPermissions = from.permissions.filter((name) => !toPermissions.has(name));
	const changedCells: CellChange[] = [];
	for (const entry of to.roles.filter((role) => fromRoles.has(roleKey(role)))) {
		for (const permission of to.permissions.filter((name) => fromPermissions.has(name))) {
			const before = from.cells[entry.role]?.[permission] as RolePermissionMatrixCell;
			const after = to.cells[entry.role]?.[permission] as RolePermissionMatrixCell;
			if (!sameCell(before, after))
				changedCells.push({ role: entry.role, permission, from: before, to: after });
		}
	}
	const identical =
		addedRoles.length +
			removedRoles.length +
			addedPermissions.length +
			removedPermissions.length +
			changedCells.length ===
		0;
	const policyVersionChange =
		from.policyVersion === to.policyVersion
			? undefined
			: {
					...(from.policyVersion === undefined ? {} : { from: from.policyVersion }),
					...(to.policyVersion === undefined ? {} : { to: to.policyVersion }),
				};
	return {
		format: MATRIX_DIFF_FORMAT,
		version: 1,
		identical,
		...(policyVersionChange === undefined ? {} : { policyVersionChange }),
		addedRoles,
		removedRoles,
		addedPermissions,
		removedPermissions,
		changedCells,
	};
}
