// Fictional people, documents and grants. The lab has no other data and cannot load any.
import type { RoleId } from "./policy";

export const people = [
	{ id: "maya", name: "Maya Chen" },
	{ id: "jon", name: "Jon Bell" },
	{ id: "ari", name: "Ari Park" },
	{ id: "sam", name: "Sam Diaz" },
] as const;
export type PersonId = (typeof people)[number]["id"];

export const teams = [
	{ id: "design", name: "Design team", members: ["maya", "sam"] },
	{ id: "research", name: "Research team", members: ["jon"] },
] as const satisfies readonly { id: string; name: string; members: readonly PersonId[] }[];
export type TeamId = (typeof teams)[number]["id"];

export const documentIds = ["atlas", "interviews"] as const;
export type DocumentId = (typeof documentIds)[number];

export interface LabDocument {
	readonly id: DocumentId;
	title: string;
	readonly status: string;
	readonly budget: string;
}

/** Fixed names for the menus. A document's title can change, its name here cannot. */
export const documentNames: Readonly<Record<DocumentId, string>> = {
	atlas: "Atlas brief",
	interviews: "Field notes",
};

export const createDocuments = (): Record<DocumentId, LabDocument> => ({
	atlas: { id: "atlas", title: "Atlas launch plan", status: "In review", budget: "$48,000" },
	interviews: {
		id: "interviews",
		title: "Customer interviews",
		status: "Draft",
		budget: "$6,500",
	},
});

export interface Grant {
	readonly id: string;
	readonly holder:
		| { readonly type: "user"; readonly id: PersonId }
		| { readonly type: "team"; readonly id: TeamId };
	readonly role: RoleId;
	readonly document: DocumentId;
	/** Minutes on the lab's clock. A grant without it does not expire. */
	readonly expiresAt?: number;
}

export const grants: readonly Grant[] = [
	{
		id: "maya-editor",
		holder: { type: "user", id: "maya" },
		role: "editor",
		document: "atlas",
		expiresAt: 10,
	},
	{
		id: "design-viewer",
		holder: { type: "team", id: "design" },
		role: "viewer",
		document: "atlas",
	},
	{
		id: "jon-viewer",
		holder: { type: "user", id: "jon" },
		role: "viewer",
		document: "atlas",
		expiresAt: 20,
	},
	{ id: "ari-owner", holder: { type: "user", id: "ari" }, role: "owner", document: "atlas" },
	// Sam also has the Design team's viewer role, whose budget deny overrides this allow.
	{
		id: "sam-owner",
		holder: { type: "user", id: "sam" },
		role: "owner",
		document: "atlas",
		expiresAt: 30,
	},
	{
		id: "maya-notes",
		holder: { type: "user", id: "maya" },
		role: "viewer",
		document: "interviews",
	},
	{
		id: "research-editor",
		holder: { type: "team", id: "research" },
		role: "editor",
		document: "interviews",
	},
	{ id: "sam-notes", holder: { type: "user", id: "sam" }, role: "owner", document: "interviews" },
];

export const personName = (id: PersonId): string =>
	people.find((person) => person.id === id)?.name ?? id;
export const teamsOf = (id: PersonId) =>
	teams.filter((team) => (team.members as readonly PersonId[]).includes(id));
/** Where a grant comes from: the person directly, or one of the teams. */
export const sourceOf = ({ holder }: Grant): string =>
	holder.type === "user"
		? "Direct"
		: (teams.find((team) => team.id === holder.id)?.name ?? holder.id);
