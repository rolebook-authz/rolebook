import { VARIANTS } from "./variants.mjs";

const table = (head, rows) =>
	[head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
/** Library messages can hold backticks and pipes. */
const code = (text) => `\`\` ${text.replaceAll("|", "\\|")} \`\``;

function cell({ decision, errors }, isPresent) {
	const text = decision ?? "no decision";
	return `${decision === "allow" && !isPresent ? `**${text}**` : text}${errors.length > 0 ? " †" : ""}`;
}

/** One table for one fact. Each column is a case, and the first two have every fact present. */
const factTable = (answers, columns) =>
	table(
		["Library", "Form", ...columns.map(([, label]) => label)],
		VARIANTS.map(({ id, library, form }) => [
			library,
			form,
			...columns.map(([name], index) => cell(answers[id][name], index < 2)),
		]),
	);

const errorRows = (answers) =>
	VARIANTS.flatMap(({ id }) =>
		Object.entries(answers[id]).flatMap(([name, { errors }]) =>
			errors.map((error) => [`\`${id}\``, `\`${name}\``, code(error)]),
		),
	);

export function renderSummary(runs, { question }) {
	const { number, recorded, runtime, platform, rolebook, libraries, answers, cedarValidator } =
		runs.at(-1);
	return `# Missing policy data: observed answers

Written by \`report.mjs\` from \`run-${number}.jsonl\`. Do not edit it. The [README](../README.md) explains the
forms, the sources and what the differences come from.

> ${question}

Every answer was given by the library itself. Recorded on ${recorded} with ${runtime} on ${platform}, Rolebook
${rolebook.version} at commit \`${rolebook.commit}\`, ${Object.entries(libraries)
		.map(([name, version]) => `\`${name}\` ${version}`)
		.join(", ")}.

- **allow** in bold: the invoice was approved although the fact was absent, null or malformed.
- **†**: the library also reported an error, listed [below](#reported-errors). An error is not a decision.
- *no decision*: the library refused the input. The application has to treat that as a denial.

## A fact that a deny rule reads: \`hold\`

The amount is 90 and the limit is 100, so only the hold can stop the approval.

${factTable(answers, [
	["present", "`false`"],
	["hold-true", "`true`"],
	["hold-absent", "absent"],
	["hold-null", "`null`"],
	["hold-malformed", '`"yes"`'],
])}

## A fact that an allow rule reads: \`amount\`

The hold is \`false\` and the limit is 100, so only the amount can stop the approval.

${factTable(answers, [
	["present", "`90`"],
	["amount-above", "`101`"],
	["amount-absent", "absent"],
	["amount-null", "`null`"],
	["amount-malformed", '`"90"`'],
])}

## Limits of this comparison

- One question, two facts and one malformed value for each. Other operators, types and policies can behave
  differently, and one spelling of a policy is not the only one a library allows.
- One pinned version of each library, and only the Node.js build of Casbin and the WebAssembly build of Cedar.
- "Guarded" means a presence test in the policy. It is not a type check. CASL and Casbin can add one with
  custom operators or functions, and an application can validate its data first. Neither was tested.
- The guards are not the same test. For \`amount\`, Casbin's \`!= null\` rejects \`null\`, while \`exists\`,
  \`has()\` and CASL's \`$exists: true\` accept a \`null\` that is present. The guarded \`null\` column therefore
  compares the guards as well as the libraries.
- Both schemas declare \`hold\` and \`amount\` as optional, so that an absent fact reaches the policy. A schema
  that requires them was not tested.
- It says nothing about speed and recommends no library.

## Reported errors

${table(["Form", "Case", "Error"], errorRows(answers))}

Cerbos reports evaluation errors in its decision log, not in the response. Schema errors are in the response.

## Cedar's validator

Cedar can check a policy against the schema before any request.

${table(
	["Policy", "Result"],
	Object.entries(cedarValidator).map(([policy, errors]) => [
		`\`${policy}.cedar\``,
		errors.length === 0 ? "accepted" : `rejected: ${errors.map(code).join("<br>")}`,
	]),
)}

## Runs

${table(
	["Run", "Recorded", "Runtime", "Libraries"],
	runs.map((run) => [
		`[${run.number}](./run-${run.number}.jsonl)`,
		run.recorded,
		`${run.runtime}, ${run.platform}`,
		Object.entries(run.libraries)
			.map(([name, version]) => `${name} ${version}`)
			.join(", "),
	]),
)}
`;
}
