import { parseCliArgs, publishRelease } from "./npm-publish.ts";

await publishRelease(parseCliArgs(process.argv.slice(2)));
