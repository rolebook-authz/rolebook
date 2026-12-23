import { cedarEngine } from "./cedar.mjs";
import { rolebookEngine } from "./rolebook.mjs";

export const ENGINES = {
	"rolebook-ordinary": rolebookEngine(false),
	"rolebook-constructor": rolebookEngine(true),
	"cedar-validated": cedarEngine(true),
	"cedar-unvalidated": cedarEngine(false),
};
