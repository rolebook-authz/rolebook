/**
 * Opt-in server-side consistency foundations. These APIs provide freshness
 * evidence, never authorization grants or automatic SQL transaction fencing.
 */
export {
	CheckpointContractError,
	checkpointLimits,
	captureCheckpointPayload,
	captureCheckpointContext,
	checkpointFloorKey,
	canonicalCheckpointFloors,
	checkpointCompatibility,
	createCheckpointObservationRegistry,
	compareCheckpointFloors,
	type CheckpointAuthority,
	type CheckpointPrincipal,
	type CheckpointOperationScope,
	type CheckpointFloor,
	type CheckpointContext,
	type CheckpointPayload,
	type CheckpointProducerRegistration,
	type CheckpointObservationRegistry,
	type CheckpointObservation,
	type CheckpointSnapshot,
	type CheckpointFloorComparison,
} from "./checkpoint-contract.js";
export * from "./checkpoint-codec.js";
export * from "./checkpoint-waiter.js";
