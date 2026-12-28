import { readFile } from "node:fs/promises";

export type ReadText = (path: string) => Promise<string>;
export const readText: ReadText = (path) => readFile(path, "utf8");

/**
 * Ends every line with \n. Git can check files out with other line endings. Browsers change those to
 * \n when they read a page, and only then compare a script or style with its hash.
 */
export const normalizeLines = (text: string): string => text.replace(/\r\n?/g, "\n");
