/**
 * `@rolebook/better-auth/react`: the React sharing kit bound to the Better Auth session.
 * Browser-safe: it imports no server module. React is a peer dependency.
 */
export {
	RolebookSharingProvider,
	type RolebookSharingProviderProps,
	useRolebookScope,
} from "./provider.js";
export { useCan } from "./use-can.js";
