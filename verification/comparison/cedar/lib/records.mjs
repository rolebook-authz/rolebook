/** One application record: who is asking, their current authority, and the loaded invoice row. */
export function record(cases, spec, invoiceId) {
	const value = { ...cases.defaults, ...spec };
	const invoice = { id: invoiceId, workspace: value.workspace, amount: value.amount };
	// `null` in the fixture means the fact is absent, not that it is null.
	if (value.hold !== null) invoice.hold = value.hold;
	if (value.category !== undefined) invoice.category = value.category;
	return {
		authority: { actor: cases.actor, limit: value.limit, approverOf: [...value.approverOf] },
		invoice,
	};
}

export const attributesOf = ({ id: _id, workspace: _workspace, ...attributes }) => attributes;
