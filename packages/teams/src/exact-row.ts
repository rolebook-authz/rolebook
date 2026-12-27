/** Whether a lookup of one team found exactly `id`, checked again on the text the row reports. */
export function foundExactly(rows: readonly { readonly team_id?: unknown }[], id: string): boolean {
	return rows.some((row) => row.team_id === id);
}
