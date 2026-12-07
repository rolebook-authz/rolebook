import type { SharingAdapter } from "@rolebook/sharing";
import type { AppResources } from "./resource-catalog";

/**
 * Importing the server module and taking `typeof definition.resources` keeps the memory
 * adapter, including `seed`. The browser client imports `AppResources` from the catalog
 * instead, whose adapter is only the generic `SharingAdapter` seam.
 */
type LeakedAdapter =
	(typeof import("./server-definition").definition.resources)["document"]["adapter"];
type LeakKeepsMemorySeed = LeakedAdapter extends { seed: (...args: never[]) => unknown }
	? true
	: false;
type SeamHasNoSeed = SharingAdapter extends { seed: (...args: never[]) => unknown } ? true : false;
type CatalogAdapter = AppResources["document"]["adapter"];
type CatalogHasSeed = CatalogAdapter extends { seed: (...args: never[]) => unknown } ? true : false;

export const leakKeepsMemorySeed: LeakKeepsMemorySeed = true;
export const seamHasNoSeed: SeamHasNoSeed = false;
export const catalogHasNoSeed: CatalogHasSeed = false;
