import { createHmac, timingSafeEqual } from "node:crypto";
import { validOpaqueId } from "../commands.js";

export type Provider = "clerk" | "workos";
export type GlobalState = "active" | "locked" | "banned" | "deleted";
export function identifier(value: unknown): string {
	if (!validOpaqueId(value)) throw new TypeError("Invalid identity identifier");
	return value;
}
export function milliseconds(value: unknown): number {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < 0 ||
		!Number.isFinite(new Date(value).getTime())
	)
		throw new TypeError("Invalid identity timestamp");
	return value;
}
function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new TypeError("Invalid webhook record");
	return value as Record<string, unknown>;
}

export function userState(provider: Provider, user: Record<string, unknown>): GlobalState {
	if (user.banned === true) return "banned";
	if (user.locked === true) return "locked";
	if (
		((provider === "clerk" || user.banned !== undefined) && user.banned !== false) ||
		((provider === "clerk" || user.locked !== undefined) && user.locked !== false)
	)
		throw new TypeError("Invalid user eligibility flags");
	return "active";
}

export interface SignedWebhook {
	readonly body: string | Uint8Array;
	readonly headers: Headers | Readonly<Record<string, string>>;
}

export function webhookVerifier(provider: Provider, secret: string, tolerance: number) {
	milliseconds(tolerance);
	if (!secret) throw new TypeError("Missing webhook secret");
	const clerk = provider === "clerk";
	const key = clerk ? Buffer.from(secret.slice(6), "base64") : secret;
	if (
		clerk &&
		(!secret.startsWith("whsec_") ||
			!key.length ||
			Buffer.from(key).toString("base64").replace(/=+$/, "") !== secret.slice(6).replace(/=+$/, ""))
	)
		throw new TypeError("Invalid Svix secret");
	return ({ headers, body }: SignedWebhook, now: number) => {
		const h = new Headers(headers);
		const bytes = Buffer.from(body);
		const svixId = clerk ? identifier(h.get("svix-id")) : undefined;
		const parts =
			h
				.get("workos-signature")
				?.split(",")
				.map((x) => x.trim()) ?? [];
		const times = clerk
			? [h.get("svix-timestamp")]
			: parts.filter((x) => x.startsWith("t=")).map((x) => x.slice(2));
		const ts = times[0];
		if (
			times.length !== 1 ||
			!ts ||
			!/^\d+$/.test(ts) ||
			Math.abs(milliseconds(now) - milliseconds(Number(ts) * (clerk ? 1000 : 1))) > tolerance
		)
			throw new Error("Invalid webhook timestamp");
		const signatures = clerk
			? (h.get("svix-signature") ?? "")
					.split(/\s+/)
					.filter((x) => x.startsWith("v1,"))
					.map((x) => x.slice(3))
			: parts.filter((x) => x.startsWith("v1=")).map((x) => x.slice(3));
		const expected = createHmac("sha256", key)
			.update(clerk ? `${svixId}.${ts}.` : `${ts}.`)
			.update(bytes)
			.digest();
		const format = clerk ? "base64" : "hex";
		if (
			!signatures.some((sig) => {
				const value = Buffer.from(sig, format);
				return (
					value.length === expected.length &&
					value.toString(format) === sig &&
					timingSafeEqual(value, expected)
				);
			})
		)
			throw new Error("Invalid webhook signature");
		const envelope = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
		const data = record(envelope.data);
		const type = identifier(clerk ? envelope.type : envelope.event);
		const eventId = svixId ?? identifier(envelope.id);
		const tsMs = milliseconds(
			clerk
				? envelope.timestamp
				: typeof envelope.created_at === "string"
					? Date.parse(envelope.created_at)
					: Number.NaN,
		);
		const common = { eventId, tsMs };
		if (type === "user.deleted" || type === "user.updated" || type === "user.created")
			return {
				...common,
				kind: "user" as const,
				id: identifier(data.id),
				state: type === "user.deleted" ? ("deleted" as const) : userState(provider, data),
			};
		const prefix = clerk ? "organizationMembership." : "organization_membership.";
		if (["created", "updated", "deleted"].some((s) => type === `${prefix}${s}`)) {
			const tenantId = identifier(clerk ? record(data.organization).id : data.organization_id);
			const id = identifier(clerk ? record(data.public_user_data).user_id : data.user_id);
			if (
				(data.organization_id !== undefined && data.organization_id !== tenantId) ||
				(data.user_id !== undefined && data.user_id !== id)
			)
				throw new TypeError("Membership identity mismatch");
			if (
				!clerk &&
				type !== `${prefix}deleted` &&
				(typeof data.status !== "string" ||
					!["active", "inactive", "pending"].includes(data.status))
			)
				throw new TypeError("Invalid membership status");
			return {
				...common,
				kind: "membership" as const,
				tenantId,
				id,
				data,
				eligible: type !== `${prefix}deleted` && (clerk || data.status === "active"),
			};
		}
		if (!clerk && (type === "group.member_added" || type === "group.member_removed")) {
			return {
				...common,
				kind: "groupMember" as const,
				groupId: identifier(data.group_id),
				membershipId: identifier(data.organization_membership_id),
			};
		}
		if (!clerk && (type === "dsync.group.user_added" || type === "dsync.group.user_removed")) {
			const user = record(data.user),
				group = record(data.group);
			const tenantId = identifier(group.organization_id);
			if (identifier(user.organization_id) !== tenantId)
				throw new TypeError("Directory event tenant mismatch");
			const directory = identifier(data.directory_id);
			if (group.directory_id !== directory || user.directory_id !== directory)
				throw new TypeError("Directory event directory mismatch");
			return { ...common, kind: "directory" as const, tenantId };
		}
		if (
			!clerk &&
			(/^dsync\.(activated|deleted)$/.test(type) ||
				/^(dsync\.(group|user)|group)\.(created|updated|deleted)$/.test(type))
		) {
			identifier(data.id);
			return { ...common, kind: "directory" as const, tenantId: identifier(data.organization_id) };
		}
		throw new TypeError("Unsupported identity webhook");
	};
}
