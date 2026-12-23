/* global console, process */
import { cedar } from "./lib/cedar.mjs";
import { ledgerCases, matchedCases } from "./lib/parity.mjs";
import { verifyPins } from "./lib/pins.mjs";

const pins = verifyPins();
for (const name of ["preparsePolicySet", "preparseSchema", "statefulIsAuthorized"])
	if (typeof cedar[name] !== "function")
		throw new Error(`cedar-wasm/nodejs does not export ${name}`);
if (cedar.getCedarVersion() !== pins.cedarWasm.version)
	throw new Error(`cedar-wasm reports ${cedar.getCedarVersion()}`);

const matched = matchedCases();
const ledger = ledgerCases();
const runtime = process.versions.bun
	? `bun ${process.versions.bun}`
	: `node ${process.versions.node}`;
for (const failure of [...matched.failures, ...ledger.failures]) console.error(`FAIL ${failure}`);
console.log(
	`${runtime}, Cedar ${cedar.getCedarVersion()}: ` +
		`matched ${matched.checks - matched.failures.length}/${matched.checks}, ` +
		`divergence ledger ${ledger.checks - ledger.failures.length}/${ledger.checks}`,
);
if (matched.failures.length + ledger.failures.length > 0) process.exitCode = 1;
