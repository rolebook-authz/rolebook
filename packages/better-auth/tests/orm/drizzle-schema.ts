/**
 * Drizzle tables for Better Auth 1.7's core tables and the organization plugin, for the Drizzle
 * cells of `core-adapters.test.ts`. Keys are Better Auth's model and field names and the columns
 * are the camelCase ones Better Auth's built-in migration creates, so the same migrated database
 * is read through Drizzle. One SQLite and one PostgreSQL variant.
 */
import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { integer, sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";

const sqliteDate = (name: string) => integer(name, { mode: "timestamp_ms" });

export const sqliteSchema = {
	user: sqliteTable("user", {
		id: sqliteText("id").primaryKey(),
		name: sqliteText("name").notNull(),
		email: sqliteText("email").notNull().unique(),
		emailVerified: integer("emailVerified", { mode: "boolean" }).notNull(),
		image: sqliteText("image"),
		createdAt: sqliteDate("createdAt").notNull(),
		updatedAt: sqliteDate("updatedAt").notNull(),
	}),
	session: sqliteTable("session", {
		id: sqliteText("id").primaryKey(),
		expiresAt: sqliteDate("expiresAt").notNull(),
		token: sqliteText("token").notNull().unique(),
		createdAt: sqliteDate("createdAt").notNull(),
		updatedAt: sqliteDate("updatedAt").notNull(),
		ipAddress: sqliteText("ipAddress"),
		userAgent: sqliteText("userAgent"),
		userId: sqliteText("userId").notNull(),
		activeOrganizationId: sqliteText("activeOrganizationId"),
	}),
	account: sqliteTable("account", {
		id: sqliteText("id").primaryKey(),
		accountId: sqliteText("accountId").notNull(),
		providerId: sqliteText("providerId").notNull(),
		userId: sqliteText("userId").notNull(),
		accessToken: sqliteText("accessToken"),
		refreshToken: sqliteText("refreshToken"),
		idToken: sqliteText("idToken"),
		accessTokenExpiresAt: sqliteDate("accessTokenExpiresAt"),
		refreshTokenExpiresAt: sqliteDate("refreshTokenExpiresAt"),
		scope: sqliteText("scope"),
		password: sqliteText("password"),
		createdAt: sqliteDate("createdAt").notNull(),
		updatedAt: sqliteDate("updatedAt").notNull(),
	}),
	verification: sqliteTable("verification", {
		id: sqliteText("id").primaryKey(),
		identifier: sqliteText("identifier").notNull(),
		value: sqliteText("value").notNull(),
		expiresAt: sqliteDate("expiresAt").notNull(),
		createdAt: sqliteDate("createdAt").notNull(),
		updatedAt: sqliteDate("updatedAt").notNull(),
	}),
	organization: sqliteTable("organization", {
		id: sqliteText("id").primaryKey(),
		name: sqliteText("name").notNull(),
		slug: sqliteText("slug").notNull().unique(),
		logo: sqliteText("logo"),
		createdAt: sqliteDate("createdAt").notNull(),
		metadata: sqliteText("metadata"),
	}),
	member: sqliteTable("member", {
		id: sqliteText("id").primaryKey(),
		organizationId: sqliteText("organizationId").notNull(),
		userId: sqliteText("userId").notNull(),
		role: sqliteText("role").notNull(),
		createdAt: sqliteDate("createdAt").notNull(),
	}),
	invitation: sqliteTable("invitation", {
		id: sqliteText("id").primaryKey(),
		organizationId: sqliteText("organizationId").notNull(),
		email: sqliteText("email").notNull(),
		role: sqliteText("role"),
		status: sqliteText("status").notNull(),
		expiresAt: sqliteDate("expiresAt").notNull(),
		createdAt: sqliteDate("createdAt").notNull(),
		inviterId: sqliteText("inviterId").notNull(),
	}),
};

const pgDate = (name: string) => timestamp(name, { withTimezone: true });

export const pgSchema = {
	user: pgTable("user", {
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		email: text("email").notNull().unique(),
		emailVerified: boolean("emailVerified").notNull(),
		image: text("image"),
		createdAt: pgDate("createdAt").notNull(),
		updatedAt: pgDate("updatedAt").notNull(),
	}),
	session: pgTable("session", {
		id: text("id").primaryKey(),
		expiresAt: pgDate("expiresAt").notNull(),
		token: text("token").notNull().unique(),
		createdAt: pgDate("createdAt").notNull(),
		updatedAt: pgDate("updatedAt").notNull(),
		ipAddress: text("ipAddress"),
		userAgent: text("userAgent"),
		userId: text("userId").notNull(),
		activeOrganizationId: text("activeOrganizationId"),
	}),
	account: pgTable("account", {
		id: text("id").primaryKey(),
		accountId: text("accountId").notNull(),
		providerId: text("providerId").notNull(),
		userId: text("userId").notNull(),
		accessToken: text("accessToken"),
		refreshToken: text("refreshToken"),
		idToken: text("idToken"),
		accessTokenExpiresAt: pgDate("accessTokenExpiresAt"),
		refreshTokenExpiresAt: pgDate("refreshTokenExpiresAt"),
		scope: text("scope"),
		password: text("password"),
		createdAt: pgDate("createdAt").notNull(),
		updatedAt: pgDate("updatedAt").notNull(),
	}),
	verification: pgTable("verification", {
		id: text("id").primaryKey(),
		identifier: text("identifier").notNull(),
		value: text("value").notNull(),
		expiresAt: pgDate("expiresAt").notNull(),
		createdAt: pgDate("createdAt").notNull(),
		updatedAt: pgDate("updatedAt").notNull(),
	}),
	organization: pgTable("organization", {
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		slug: text("slug").notNull().unique(),
		logo: text("logo"),
		createdAt: pgDate("createdAt").notNull(),
		metadata: text("metadata"),
	}),
	member: pgTable("member", {
		id: text("id").primaryKey(),
		organizationId: text("organizationId").notNull(),
		userId: text("userId").notNull(),
		role: text("role").notNull(),
		createdAt: pgDate("createdAt").notNull(),
	}),
	invitation: pgTable("invitation", {
		id: text("id").primaryKey(),
		organizationId: text("organizationId").notNull(),
		email: text("email").notNull(),
		role: text("role"),
		status: text("status").notNull(),
		expiresAt: pgDate("expiresAt").notNull(),
		createdAt: pgDate("createdAt").notNull(),
		inviterId: text("inviterId").notNull(),
	}),
};

/**
 * The PostgreSQL schema with Better Auth renames and `usePlural`, for the Drizzle Sharing arm: keys
 * are Better Auth's model names with an `s` (`persons`, `memberships`, ...), the user model is
 * `person` with `email` renamed to `emailAddress`, the member model is `membership` with
 * `organizationId` renamed to `orgId`, and the physical tables and columns have other names again
 * (`app_people`, `email_address`, `app_memberships`, `org_id`). Better Auth's own migration creates
 * exactly these physical names from `RENAMED_PHYSICAL`.
 */
export const RENAMED_MODELS = {
	user: { modelName: "person", fields: { email: "emailAddress" } },
	member: { modelName: "membership", fields: { organizationId: "orgId" } },
} as const;

/** The same renames, spelled with the physical names, for Better Auth's Kysely migration. */
export const RENAMED_PHYSICAL = {
	user: { modelName: "app_people", fields: { email: "email_address" } },
	member: { modelName: "app_memberships", fields: { organizationId: "org_id" } },
} as const;

export const renamedPgSchema = {
	persons: pgTable("app_people", {
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		emailAddress: text("email_address").notNull().unique(),
		emailVerified: boolean("emailVerified").notNull(),
		image: text("image"),
		createdAt: pgDate("createdAt").notNull(),
		updatedAt: pgDate("updatedAt").notNull(),
	}),
	sessions: pgSchema.session,
	accounts: pgSchema.account,
	verifications: pgSchema.verification,
	organizations: pgSchema.organization,
	memberships: pgTable("app_memberships", {
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		userId: text("userId").notNull(),
		role: text("role").notNull(),
		createdAt: pgDate("createdAt").notNull(),
	}),
	invitations: pgSchema.invitation,
};
