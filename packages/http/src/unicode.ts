/** True when `value` has no unpaired UTF-16 surrogate, so it can be encoded as UTF-8. */
export function isWellFormed(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const unit = value.charCodeAt(index);
		if (unit >= 0xdc00 && unit <= 0xdfff) return false;
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			index += 1;
		}
	}
	return true;
}
