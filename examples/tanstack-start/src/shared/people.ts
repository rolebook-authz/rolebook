/** The demo's fixed people. The sign-in page lists them, and the seed script creates them. */
export const PEOPLE = {
	alice: { name: "Alice", email: "alice@example.test", note: "Owns Acme's plan, reads Globex's" },
	bob: { name: "Bob", email: "bob@example.test", note: "In Acme, with no access to its plan yet" },
	oscar: { name: "Oscar", email: "oscar@example.test", note: "Only in Globex, and owns its plan" },
} as const;
export type Person = keyof typeof PEOPLE;
