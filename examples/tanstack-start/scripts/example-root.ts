import { fileURLToPath } from "node:url";

/** This example's directory, wherever a script is started from. Its `data/` holds the database. */
export const EXAMPLE_ROOT = fileURLToPath(new URL("..", import.meta.url));
