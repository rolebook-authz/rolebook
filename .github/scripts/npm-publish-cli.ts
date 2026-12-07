import { parseCliArgs, publishRelease } from "./npm-publish.ts";

publishRelease(parseCliArgs(process.argv.slice(2)));
