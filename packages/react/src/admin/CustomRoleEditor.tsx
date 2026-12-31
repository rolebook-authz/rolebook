import {
	type ReactNode,
	useEffect,
	useId,
	useInsertionEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { AdminFormatter, AdminMessageKey, AdminMessages } from "./messages.js";
import { list, type UsageRow, previewChange, record, text, usageRow } from "./parse.js";
import {
	AdminButton,
	invoke,
	useAdminText,
	useIsomorphicLayoutEffect,
	useRegions,
} from "./shared.js";
import type {
	CustomRoleLabel,
	CustomRoleOperatorTransport,
	CustomRolePreviewChange,
	CustomRoleSetEntry,
	CustomRoleSetResult,
	CustomRoleTemplate,
} from "./types.js";

/**
 * Props of `CustomRoleEditor`.
 *
 * **Operator / connector surface only.** `operatorTransport` reaches `customRoles.*`, which can
 * change every tenant's access and which Rolebook does not authorize (docs/SECURITY_MODEL.md,
 * "Trust boundaries"). Render this editor only in an operator console whose server authenticates
 * and authorizes the operator before it calls `customRoles.*`. Tenant actors must never reach
 * `customRoles.*`, directly or through this transport.
 */
export interface CustomRoleEditorProps {
	/** `customRoles.preview`, `customRoles.usage` and `customRoles.set`, behind operator auth. */
	readonly operatorTransport: CustomRoleOperatorTransport;
	/** The tenant whose custom roles are edited. */
	readonly tenantId: string;
	/**
	 * The tenant's complete current set of live custom roles (for example from `customRoles.list`).
	 * Saving replaces the whole set, so every other role is sent back unchanged.
	 */
	readonly roles: readonly CustomRoleSetEntry[];
	/**
	 * The `revision` `customRoles.list` answered together with `roles`. Pass it so that a preview
	 * of roles someone else changed since then is refused. Without it, saving can undo that change.
	 */
	readonly revision?: string;
	/** The policy `generation` `customRoles.list` answered together with `roles`. */
	readonly generation?: string;
	/** The template roles a custom role may be derived from, with the permissions each bounds. */
	readonly templates: readonly CustomRoleTemplate[];
	/** The existing role to edit or remove. Omit to create a new role. */
	readonly editing?: { readonly resourceType: string; readonly name: CustomRoleLabel };
	/**
	 * Called once with the server's answer after a save the server accepted, also when `roles` no
	 * longer has the edited role by then. Not called when the editor was unmounted, or `tenantId` or the
	 * role in `editing` changed, while the save was running, nor when it ends while the editor is hidden
	 * in an `<Activity>` or behind a `<Suspense>` fallback.
	 */
	readonly onSaved?: (result: Extract<CustomRoleSetResult, { readonly ok: true }>) => void;
	readonly messages?: Partial<AdminMessages>;
}

const SLUG = /^[a-z][a-z0-9_]{0,47}$/;

interface Draft {
	readonly resourceType: string;
	readonly slug: string;
	readonly template: string;
	readonly permissions: readonly string[];
	readonly remove: boolean;
}

interface PreviewOk {
	readonly kind: "ok";
	readonly revision: string;
	readonly generation: string;
	readonly changes: readonly CustomRolePreviewChange[];
	readonly usage: readonly UsageRow[];
}

type PreviewOutcome =
	| PreviewOk
	| { readonly kind: "refused"; readonly code: string }
	| { readonly kind: "usageRefused"; readonly code: string }
	| { readonly kind: "unreadable" };

type PreviewState =
	| { readonly kind: "none" }
	| { readonly kind: "running"; readonly fingerprint: string; readonly token: object }
	| {
			readonly kind: "done";
			readonly fingerprint: string;
			readonly roles: readonly CustomRoleSetEntry[];
			readonly outcome: PreviewOutcome;
	  };

/** The codes that mean the roles or the policy changed since they were loaded. */
const isConflict = (code: string) => code === "REVISION_CONFLICT" || code === "GENERATION_CONFLICT";

const keyOf = (resourceType: string, name: string) => JSON.stringify([resourceType, name]);

/** Whether a stored role can be shown by this editor: allow rules inside its template only. */
function representable(
	role: CustomRoleSetEntry,
	templates: readonly CustomRoleTemplate[],
): boolean {
	const template = templates.find(
		(item) => item.resourceType === role.resourceType && item.role === role.template,
	);
	return (
		template !== undefined &&
		role.rules.every(
			(rule) =>
				rule.effect === "allow" &&
				rule.where === undefined &&
				rule.fields === undefined &&
				template.permissions.includes(rule.permission),
		)
	);
}

/**
 * The reasons saving is refused, in display order. Empty means the save may be sent. The rule:
 *
 * 1. A preview must have completed for exactly the current draft: the same tenant, the same
 *    complete role set and the same loaded `revision` and `generation`. Any edit, or a new value
 *    of one of those props, invalidates it for good: undoing the edit does not bring it back.
 * 2. That preview must be `ok: true` / `PREVIEWED` for this tenant and well formed, and usage must
 *    be `ok: true` / `COUNTED` for this tenant with a count for every changed role. A refusal, a
 *    transport error or an unreadable answer blocks. So does a preview of another revision or
 *    generation than the supplied one, even when it is `ok: true`.
 * 3. It must change something.
 * 4. Every change must end acceptably: `after` is `available`, or `after` is `retired` for the
 *    one role this draft deliberately removes. Any other end state (`absent`, `invalid`,
 *    `template_missing`, `exceeds_template`, or `retired` for a role not being removed) blocks.
 */
function blockers(
	t: AdminFormatter,
	preview: PreviewState,
	removing: string | undefined,
): string[] {
	if (preview.kind !== "done") return [t("roles.blocked.noPreview")];
	const outcome = preview.outcome;
	if (outcome.kind === "refused") {
		const key = isConflict(outcome.code) ? "roles.blocked.conflict" : "roles.blocked.failed";
		return [t(key, { code: outcome.code })];
	}
	if (outcome.kind === "usageRefused") return [t("roles.blocked.usage", { code: outcome.code })];
	if (outcome.kind === "unreadable") return [t("roles.blocked.unreadable")];
	if (outcome.changes.length === 0) return [t("roles.blocked.nothing")];
	const reasons: string[] = [];
	for (const change of outcome.changes) {
		const deliberate =
			change.after === "retired" && removing === keyOf(change.resourceType, change.name);
		if (change.after === "available" || deliberate) continue;
		reasons.push(
			t("roles.blocked.change", {
				role: `${change.resourceType} ${change.name}`,
				status: t(`roles.status.${change.after}` as AdminMessageKey),
			}),
		);
	}
	return reasons;
}

/**
 * A template-bounded custom-role editor for an **operator console**: name a role, derive it from
 * a template role of its resource type, and choose its permissions from those the template
 * grants (allow rules only). An existing role can be edited or removed; a role with rules this
 * editor cannot show (denies, conditions, fields, or permissions outside its template) is not
 * editable here.
 *
 * Before saving it shows the blast radius from `customRoles.preview` and `customRoles.usage`:
 * every role whose status or permissions would change, the permissions gained and lost, and the
 * memberships and open invitations holding each. Save is refused until a preview of the current
 * draft has completed and reports no blocking issue (see the rule on `blockers` in the source and
 * in the documentation), and any edit invalidates the preview. Save sends the previewed set with
 * the preview's `revision` as `expectedRevision` and its `generation` as `expectedGeneration`, so
 * a change made by someone else in between is refused by the server, not overwritten.
 *
 * UI only: the server validates and authorizes every preview and save. This component enforces
 * nothing; it only refuses to send what it has not shown. Tenant actors must never reach
 * `customRoles.*` (docs/SECURITY_MODEL.md, "Trust boundaries").
 */
export function CustomRoleEditor(props: CustomRoleEditorProps): ReactNode {
	const t = useAdminText(props.messages);
	const headingId = useId();
	const { tenantId } = props;
	// The role a save belongs to. Two tenants may have a role of the same name.
	const saveTargetKey = JSON.stringify([
		tenantId,
		props.editing === undefined ? "new" : [props.editing.resourceType, props.editing.name],
	]);
	// One token per time a target is shown, so returning to it does not revive its earlier save.
	// Replaced within the commit: a render React discards does not count as a switch, and a save that
	// ends right after the commit, before any effect has run, is already recognized as left behind.
	const targetToken = useMemo(() => ({ replaced: false }), [saveTargetKey]);
	const committedTarget = useRef(targetToken);
	useInsertionEffect(() => {
		if (committedTarget.current !== targetToken) committedTarget.current.replaced = true;
		committedTarget.current = targetToken;
	}, [targetToken]);
	const editorMounted = useRef(true);
	useInsertionEffect(() => {
		editorMounted.current = true;
		return () => {
			editorMounted.current = false;
		};
	}, []);
	// Hiding the editor in an `<Activity>`, or behind a `<Suspense>` fallback, ends its layout effects but
	// not its insertion effects. They end, and start again, within the commit that hides or shows it.
	// Starts `false`: an editor first rendered in a hidden `<Activity>` has not been shown yet.
	const shown = useRef(false);
	useIsomorphicLayoutEffect(() => {
		shown.current = true;
		return () => {
			shown.current = false;
		};
	}, []);
	const editing =
		props.editing === undefined
			? undefined
			: props.roles.find(
					(role) =>
						role.resourceType === props.editing?.resourceType && role.name === props.editing.name,
				);

	let body: ReactNode;
	if (props.templates.length === 0) body = <p>{t("roles.noTemplates")}</p>;
	else if (props.editing !== undefined && editing === undefined)
		body = <p role="alert">{t("roles.notFound")}</p>;
	else if (editing !== undefined && !representable(editing, props.templates))
		body = <p>{t("roles.unrepresentable")}</p>;
	else
		body = (
			<EditorForm
				key={saveTargetKey}
				{...props}
				onSaved={(result) => {
					// A save that ends after a switch, an unmount or hiding says nothing about what is shown now.
					if (!targetToken.replaced && editorMounted.current && shown.current)
						props.onSaved?.(result);
				}}
				editingRole={editing}
				t={t}
			/>
		);

	return (
		<section aria-labelledby={headingId} data-rolebook-custom-role-editor="">
			<h2 id={headingId}>{t("roles.title")}</h2>
			<p>{t("roles.operatorOnly")}</p>
			<p>{t("admin.serverDecides")}</p>
			{body}
		</section>
	);
}

function initialDraft(
	editing: CustomRoleSetEntry | undefined,
	templates: readonly CustomRoleTemplate[],
): Draft {
	if (editing !== undefined)
		return {
			resourceType: editing.resourceType,
			slug: editing.name.slice("custom:".length),
			template: editing.template,
			permissions: editing.rules.map((rule) => rule.permission).sort(),
			remove: false,
		};
	const first = templates[0] as CustomRoleTemplate;
	return {
		resourceType: first.resourceType,
		slug: "",
		template: first.role,
		permissions: [],
		remove: false,
	};
}

function EditorForm(
	props: CustomRoleEditorProps & {
		readonly editingRole: CustomRoleSetEntry | undefined;
		readonly t: AdminFormatter;
	},
): ReactNode {
	const { t, templates, operatorTransport, tenantId, editingRole } = props;
	const { revision: loadedRevision, generation: loadedGeneration } = props;
	const [draft, setDraft] = useState<Draft>(() => initialDraft(editingRole, templates));
	const [storedPreview, setPreview] = useState<PreviewState>({ kind: "none" });
	// Changes whenever an earlier preview stops counting. A preview that ends in an older generation
	// is dropped.
	const previewGeneration = useRef(0);
	const [saving, setSaving] = useState(false);
	// Refuses a second save, or a preview, activated before `saving` is rendered.
	const saveRunning = useRef(false);
	const { announce, clear, regions } = useRegions();
	const ids = {
		type: useId(),
		name: useId(),
		nameHint: useId(),
		template: useId(),
		remove: useId(),
		blockers: useId(),
		blast: useId(),
	};

	const resourceTypes = [...new Set(templates.map((item) => item.resourceType))];
	const typeTemplates = templates.filter((item) => item.resourceType === draft.resourceType);
	const template = typeTemplates.find((item) => item.role === draft.template);
	const name = `custom:${draft.slug}` as CustomRoleLabel;
	const nameValid = SLUG.test(draft.slug);
	const draftKey = keyOf(draft.resourceType, name);
	const originalKey =
		editingRole === undefined ? undefined : keyOf(editingRole.resourceType, editingRole.name);
	const collides =
		editingRole === undefined &&
		props.roles.some((role) => keyOf(role.resourceType, role.name) === draftKey);

	// The complete desired set: every other role unchanged, then this role (unless removed).
	const desired = useMemo<readonly CustomRoleSetEntry[]>(() => {
		const others = props.roles.filter(
			(role) => keyOf(role.resourceType, role.name) !== (originalKey ?? draftKey),
		);
		if (draft.remove) return others;
		return [
			...others,
			{
				resourceType: draft.resourceType,
				name,
				template: draft.template,
				rules: draft.permissions.map((permission) => ({ effect: "allow" as const, permission })),
			},
		];
	}, [props.roles, originalKey, draftKey, draft, name]);
	const fingerprint = JSON.stringify([
		tenantId,
		props.roles,
		desired,
		// Also what `desired` leaves out, such as the template of a role being removed.
		draft,
		loadedRevision ?? null,
		loadedGeneration ?? null,
	]);
	// The effect below removes an invalidated preview only after this render is committed.
	const preview: PreviewState =
		storedPreview.kind !== "none" && storedPreview.fingerprint === fingerprint
			? storedPreview
			: { kind: "none" };

	// Track committed fingerprint changes during render so an edit made while hidden in `<Activity>`
	// (when passive effects are disconnected) still invalidates the preview, even if the props
	// return to an earlier fingerprint before reveal. Clear announcements only when a preview was
	// dropped, so a save's announcement survives the reload `onSaved` triggers.
	const [seenFingerprint, setSeenFingerprint] = useState(fingerprint);
	const [fingerprintEpoch, setFingerprintEpoch] = useState(0);
	const [clearAnnouncementEpoch, setClearAnnouncementEpoch] = useState(0);
	if (seenFingerprint !== fingerprint) {
		setSeenFingerprint(fingerprint);
		setFingerprintEpoch((epoch) => epoch + 1);
		if (storedPreview.kind !== "none") {
			setPreview({ kind: "none" });
			setClearAnnouncementEpoch((epoch) => epoch + 1);
		}
	}

	// Advance preview generation and clear invalidated preview announcements after commit.
	const previousEpoch = useRef(fingerprintEpoch);
	const previousClearEpoch = useRef(clearAnnouncementEpoch);
	useEffect(() => {
		if (previousEpoch.current === fingerprintEpoch) return;
		previousEpoch.current = fingerprintEpoch;
		previewGeneration.current += 1;
		if (previousClearEpoch.current === clearAnnouncementEpoch) return;
		previousClearEpoch.current = clearAnnouncementEpoch;
		clear();
	}, [clear, clearAnnouncementEpoch, fingerprintEpoch]);

	const update = (change: Partial<Draft>) => setDraft((current) => ({ ...current, ...change }));

	const draftErrors: string[] = [];
	if (!nameValid) draftErrors.push(t("roles.blocked.invalidName"));
	if (collides) draftErrors.push(t("roles.blocked.exists"));
	const reasons =
		draftErrors.length > 0
			? draftErrors
			: blockers(t, preview, draft.remove ? originalKey : undefined);
	const canSave = reasons.length === 0 && !saving;

	const runPreview = () => {
		if (draftErrors.length > 0 || preview.kind === "running" || saveRunning.current) return;
		// The effect above may not have run for this render yet: it must not drop the preview that
		// starts here.
		previousEpoch.current = fingerprintEpoch;
		previousClearEpoch.current = clearAnnouncementEpoch;
		const generation = ++previewGeneration.current;
		const token = {};
		const roles = desired;
		clear();
		setPreview({ kind: "running", fingerprint, token });
		const removing = draft.remove ? originalKey : undefined;
		const finish = (outcome: PreviewOutcome) => {
			// The draft moved on, or a save ran, since this preview started: it says nothing about what
			// would be saved now.
			if (previewGeneration.current !== generation) return;
			const done: PreviewState = { kind: "done", fingerprint, roles, outcome };
			setPreview((current) =>
				current.kind === "running" && current.token === token ? done : current,
			);
			const blocked = blockers(t, done, removing);
			if (blocked.length === 0)
				announce("status", t("roles.ready", { count: (outcome as PreviewOk).changes.length }));
			else announce("alert", blocked.join(" "));
		};
		void (async (): Promise<PreviewOutcome> => {
			const answer = record(
				await invoke(() =>
					operatorTransport.preview({
						tenantId,
						roles,
						...(loadedRevision === undefined ? {} : { expectedRevision: loadedRevision }),
						...(loadedGeneration === undefined ? {} : { expectedGeneration: loadedGeneration }),
					}),
				),
			);
			if (answer?.ok === false) {
				const code = text(answer.code);
				return code === undefined ? { kind: "unreadable" } : { kind: "refused", code };
			}
			const changes = list(answer?.changes, previewChange);
			const revision = text(answer?.revision);
			const generation = text(answer?.generation);
			if (
				answer?.ok !== true ||
				answer.code !== "PREVIEWED" ||
				answer.tenantId !== tenantId ||
				changes === undefined ||
				revision === undefined ||
				generation === undefined
			)
				return { kind: "unreadable" };
			// A server that ignored the preconditions previewed a set built from stale roles.
			if (loadedRevision !== undefined && revision !== loadedRevision)
				return { kind: "refused", code: "REVISION_CONFLICT" };
			if (loadedGeneration !== undefined && generation !== loadedGeneration)
				return { kind: "refused", code: "GENERATION_CONFLICT" };
			if (changes.length === 0) return { kind: "ok", revision, generation, changes, usage: [] };
			const counted = record(
				await invoke(() =>
					operatorTransport.usage({
						tenantId,
						roles: changes.map((change) => ({
							resourceType: change.resourceType,
							label: change.name,
						})),
					}),
				),
			);
			if (counted?.ok === false) {
				const code = text(counted.code);
				return code === undefined ? { kind: "unreadable" } : { kind: "usageRefused", code };
			}
			const usage = list(counted?.usage, usageRow);
			if (
				counted?.ok !== true ||
				counted.code !== "COUNTED" ||
				counted.tenantId !== tenantId ||
				usage === undefined ||
				!changes.every((change) =>
					usage.some(
						(row) => row.resourceType === change.resourceType && row.label === change.name,
					),
				)
			)
				return { kind: "unreadable" };
			return { kind: "ok", revision, generation, changes, usage };
		})().then(finish, () => finish({ kind: "unreadable" }));
	};

	const save = () => {
		if (!canSave || saveRunning.current) return;
		if (preview.kind !== "done" || preview.outcome.kind !== "ok") return;
		const { roles, outcome } = preview;
		saveRunning.current = true;
		previewGeneration.current += 1;
		setSaving(true);
		const done = (tone: "status" | "alert", message: string) => {
			saveRunning.current = false;
			setSaving(false);
			previewGeneration.current += 1;
			// Whatever the answer, the next save needs a new preview of the then-current roles.
			setPreview({ kind: "none" });
			announce(tone, message);
		};
		invoke(() =>
			operatorTransport.save({
				tenantId,
				roles,
				expectedRevision: outcome.revision,
				expectedGeneration: outcome.generation,
			}),
		).then(
			(answer) => {
				const fields = record(answer);
				const revision = text(fields?.revision);
				const code = text(fields?.code);
				if (
					fields?.ok === true &&
					(code === "SET" || code === "UNCHANGED") &&
					revision !== undefined
				) {
					done("status", t("roles.saved", { revision }));
					props.onSaved?.({ ok: true, code, revision });
				} else if (fields?.ok === false && code !== undefined)
					done("alert", t(isConflict(code) ? "roles.saveConflict" : "roles.saveFailed", { code }));
				else done("alert", t("roles.saveUnknown"));
			},
			() => done("alert", t("roles.saveUnknown")),
		);
	};

	const shown = preview.kind === "done" ? preview.outcome : undefined;

	return (
		<form
			aria-busy={preview.kind === "running" || saving}
			onSubmit={(event) => {
				event.preventDefault();
			}}
		>
			{regions}
			<div>
				<label htmlFor={ids.type}>{t("roles.resourceType")}</label>
				<select
					id={ids.type}
					value={draft.resourceType}
					disabled={editingRole !== undefined}
					onChange={(event) => {
						const resourceType = event.currentTarget.value;
						const first = templates.find((item) => item.resourceType === resourceType);
						update({ resourceType, template: first?.role ?? "", permissions: [] });
					}}
				>
					{resourceTypes.map((type) => (
						<option key={type} value={type}>
							{type}
						</option>
					))}
				</select>
			</div>
			<div>
				<label htmlFor={ids.name}>{t("roles.name")}</label>
				<span aria-hidden="true">custom:</span>
				<input
					id={ids.name}
					type="text"
					value={draft.slug}
					readOnly={editingRole !== undefined}
					aria-describedby={ids.nameHint}
					aria-invalid={draft.slug !== "" && !nameValid ? "true" : undefined}
					autoComplete="off"
					spellCheck={false}
					onChange={(event) => update({ slug: event.currentTarget.value })}
				/>
				<p id={ids.nameHint}>{t("roles.nameHint")}</p>
			</div>
			<div>
				<label htmlFor={ids.template}>{t("roles.template")}</label>
				<select
					id={ids.template}
					value={draft.template}
					disabled={draft.remove}
					onChange={(event) => {
						const role = event.currentTarget.value;
						const next = typeTemplates.find((item) => item.role === role);
						update({
							template: role,
							permissions: draft.permissions.filter((permission) =>
								next?.permissions.includes(permission),
							),
						});
					}}
				>
					{typeTemplates.map((item) => (
						<option key={item.role} value={item.role}>
							{item.label ?? item.role}
						</option>
					))}
				</select>
			</div>
			<fieldset disabled={draft.remove}>
				<legend>{t("roles.permissions")}</legend>
				{(template?.permissions ?? []).map((permission) => (
					<PermissionBox
						key={permission}
						permission={permission}
						checked={draft.permissions.includes(permission)}
						onChange={(checked) =>
							update({
								permissions: checked
									? [...draft.permissions, permission].sort()
									: draft.permissions.filter((item) => item !== permission),
							})
						}
					/>
				))}
			</fieldset>
			{editingRole === undefined ? null : (
				<div>
					<input
						id={ids.remove}
						type="checkbox"
						checked={draft.remove}
						onChange={(event) => update({ remove: event.currentTarget.checked })}
					/>
					<label htmlFor={ids.remove}>{t("roles.remove")}</label>
				</div>
			)}
			<div>
				<AdminButton
					unavailable={draftErrors.length > 0 || preview.kind === "running" || saving}
					onActivate={runPreview}
				>
					{preview.kind === "running" ? t("roles.previewing") : t("roles.preview")}
				</AdminButton>
			</div>
			{shown?.kind === "ok" ? <BlastRadius outcome={shown} t={t} headingId={ids.blast} /> : null}
			<ul id={ids.blockers} data-rolebook-save-blockers="">
				{reasons.map((reason, index) => (
					<li key={`${index}:${reason}`}>{reason}</li>
				))}
			</ul>
			<AdminButton unavailable={!canSave} describedBy={ids.blockers} onActivate={save}>
				{saving ? t("roles.saving") : t("roles.save")}
			</AdminButton>
		</form>
	);
}

function PermissionBox(props: {
	readonly permission: string;
	readonly checked: boolean;
	readonly onChange: (checked: boolean) => void;
}): ReactNode {
	const id = useId();
	return (
		<div>
			<input
				id={id}
				type="checkbox"
				checked={props.checked}
				onChange={(event) => props.onChange(event.currentTarget.checked)}
			/>
			<label htmlFor={id}>{props.permission}</label>
		</div>
	);
}

function BlastRadius(props: {
	readonly outcome: PreviewOk;
	readonly t: AdminFormatter;
	readonly headingId: string;
}): ReactNode {
	const { outcome, t } = props;
	const names = (values: readonly string[]) => (values.length === 0 ? "—" : values.join(", "));
	return (
		<div data-rolebook-blast-radius="">
			<h3 id={props.headingId}>{t("roles.blast")}</h3>
			{outcome.changes.length === 0 ? (
				<p>{t("roles.blast.none")}</p>
			) : (
				<table aria-labelledby={props.headingId}>
					<thead>
						<tr>
							<th scope="col">{t("roles.blast.role")}</th>
							<th scope="col">{t("roles.blast.before")}</th>
							<th scope="col">{t("roles.blast.after")}</th>
							<th scope="col">{t("roles.blast.gained")}</th>
							<th scope="col">{t("roles.blast.lost")}</th>
							<th scope="col">{t("roles.blast.memberships")}</th>
							<th scope="col">{t("roles.blast.invitations")}</th>
						</tr>
					</thead>
					<tbody>
						{outcome.changes.map((change, index) => {
							const usage = outcome.usage.find(
								(row) => row.resourceType === change.resourceType && row.label === change.name,
							) as UsageRow;
							return (
								// A hostile answer may repeat a role; the server's order is kept.
								<tr key={index} data-after={change.after}>
									<th scope="row">{`${change.resourceType} ${change.name}`}</th>
									<td>{t(`roles.status.${change.before}` as AdminMessageKey)}</td>
									<td>{t(`roles.status.${change.after}` as AdminMessageKey)}</td>
									<td>{names(change.permissions.gained)}</td>
									<td>{names(change.permissions.lost)}</td>
									<td>{usage.memberships}</td>
									<td>{usage.invitations}</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
		</div>
	);
}
