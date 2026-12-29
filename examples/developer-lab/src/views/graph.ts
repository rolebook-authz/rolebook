import { documentNames, people, personName, sourceOf } from "../fixture";
import { closureOf, edgesOf, effectOf, inheritEdges, ruleEdges } from "../graph";
import { html, json, type Markup } from "../html";
import type { LabState } from "../lab";
import { checks, policy, type RoleId, roleIds } from "../policy";
import { badge, button, documentSelect, intro, more, personSelect, row } from "./parts";

const NODE = { height: 38, role: 104, target: 128 } as const;
const WIDTH = 440;
const HEIGHT = checks.length * 58;
const TARGET_X = WIDTH - NODE.target - 4;
const ROLE_X = 4;
const spread = (index: number, count: number) => ((index + 0.5) * HEIGHT) / count;
const roleY = (role: RoleId) => spread(roleIds.indexOf(role), roleIds.length);
const checkY = (id: string) =>
	spread(
		checks.findIndex((check) => check.id === id),
		checks.length,
	);

const node = (
	action: "role" | "check",
	id: string,
	label: string,
	{
		x,
		y,
		width,
		pressed,
		kind,
	}: { x: number; y: number; width: number; pressed: boolean; kind: string },
): Markup =>
	html`<g class="node ${kind}" role="button" tabindex="0" aria-pressed="${String(pressed)}" aria-label="${label}" data-do="${action}" data-value="${id}" data-key="node:${action}:${id}">
		<rect x="${x}" y="${y - NODE.height / 2}" width="${width}" height="${NODE.height}" rx="8"/>
		<text x="${x + width / 2}" y="${y + 5}" text-anchor="middle">${label}</text>
	</g>`;

function diagram({ role: selected, check: chosen }: LabState): Markup {
	const reached = closureOf(selected);
	const from = ROLE_X + NODE.role;
	const middle = (from + TARGET_X) / 2;
	return html`<svg class="graph" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="group" aria-label="Roles on the left, actions and fields on the right. The list below has the same rules.">
		${inheritEdges.map((edge) => {
			const x = ROLE_X + NODE.role / 2;
			const down = roleY(edge.from) < roleY(edge.to) ? 1 : -1;
			const start = roleY(edge.from) + (down * NODE.height) / 2;
			const end = roleY(edge.to) - (down * NODE.height) / 2;
			return html`<g class="inherit ${reached.includes(edge.from) ? "" : "dim"}" aria-hidden="true">
				<path d="M${x} ${start}V${end}m-5 ${down * -7}l5 ${down * 7}l5 ${down * -7}"/>
				<text x="${x + 9}" y="${(start + end) / 2 + 4}">inherits</text>
			</g>`;
		})}
		${ruleEdges.map(({ role, check, effect }) => {
			const [y1, y2] = [roleY(role), checkY(check.id)];
			// A deny ends a little lower, so that it does not hide the allow it overrides.
			const end = effect === "deny" ? y2 + 7 : y2 - 5;
			const classes = [
				"edge",
				effect,
				reached.includes(role) ? "" : "dim",
				check.id === chosen.id ? "chosen" : "",
			];
			return html`<path class="${classes.join(" ")}" aria-hidden="true" d="M${from} ${y1}C${middle} ${y1} ${middle} ${end} ${TARGET_X} ${end}"/>`;
		})}
		${roleIds.map((role) =>
			node("role", role, role, {
				x: ROLE_X,
				y: roleY(role),
				width: NODE.role,
				pressed: role === selected,
				kind: reached.includes(role) ? "reached" : "",
			}),
		)}
		${checks.map((check) => {
			const effect = effectOf(selected, check);
			return node(
				"check",
				check.id,
				`${{ allow: "✓", deny: "×", none: "–" }[effect]} ${check.label}`,
				{
					x: TARGET_X,
					y: checkY(check.id),
					width: NODE.target,
					pressed: check.id === chosen.id,
					kind: effect,
				},
			);
		})}
	</svg>`;
}

export function graphView(state: LabState): Markup {
	const { scenario, role, check } = state;
	const { person, document } = scenario.selection;
	const live = scenario.explain(person, document, check);
	const effect = effectOf(role, check);
	const holders = people.flatMap(({ id, name }) =>
		scenario
			.grantsOf(id)
			.filter((grant) => grant.role === role && scenario.isActive(grant))
			.map((grant) => ({ id, name, grant })),
	);
	return html`${intro("Policy graph", "Select a role to follow its rules, or an action to check it live. An editor inherits what a viewer can and cannot do.")}
	<div class="grid">
		<div class="stack">
			${diagram(state)}
			<p class="note">Solid green lines allow. Dashed red lines deny, and a deny always wins.</p>
		</div>
		<section class="stack" aria-labelledby="live-title">
			<h2 id="live-title">Live check: ${check.label}</h2>
			<div class="form pair">${personSelect(state)}${documentSelect(state)}</div>
			<div class="explain ${live.allowed ? "yes" : "no"}">
				<h3 data-live>${personName(person)}: ${live.allowed ? "allowed" : "denied"}</h3>
				<p>${live.reason}</p>
			</div>
			<p class="note">The ${role} role alone ${{ allow: "allows", deny: "denies", none: "has no rule for" }[effect]} this. The live check counts every active grant.</p>
			${button("inspect", `${person}/${document}/${check.id}`, "Open in the debugger", { kind: "link" })}
		</section>
	</div>
	<div class="grid">
		<section aria-labelledby="rules-title">
			<h2 id="rules-title">Rules of ${role}</h2>
			<ul class="rows" data-rules>${edgesOf(role).map((edge) =>
				row(
					html`<strong>${edge.check.label}</strong><p class="note">${edge.role === role ? "Direct" : `Inherited from ${edge.role}`}</p>`,
					badge(edge.effect, edge.effect === "allow" ? "yes" : "no"),
				),
			)}</ul>
		</section>
		<section aria-labelledby="holders-title">
			<h2 id="holders-title">Who has it now</h2>
			${
				holders.length === 0
					? html`<p>No active grant of this role.</p>`
					: html`<ul class="rows">${holders.map(({ id, name, grant }) =>
							row(
								html`<strong>${name}</strong><p class="note">${documentNames[grant.document]} · ${sourceOf(grant)}</p>`,
								button("inspect", `${id}/${grant.document}/${check.id}`, "Debug", {
									kind: "link",
									name: `Debug ${name} on ${documentNames[grant.document]}`,
								}),
							),
						)}</ul>`
			}
		</section>
	</div>
	${more("Policy definition", html`<pre>${json(policy)}</pre>`)}`;
}
