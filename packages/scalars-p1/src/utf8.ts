/**
 * Strict UTF-8 well-formedness (Unicode Table 3-7): no overlong forms, no encoded surrogates, no
 * scalar above U+10FFFF, no truncated or stray continuation bytes. The parser decodes strings on
 * the assumption that this check passed for the whole input.
 */
export function isValidUtf8(bytes: Uint8Array): boolean {
	const length = bytes.length;
	let index = 0;
	while (index < length) {
		const lead = bytes[index] as number;
		if (lead < 0x80) {
			index += 1;
			continue;
		}
		let continuation: number;
		let low = 0x80;
		let high = 0xbf;
		if (lead >= 0xc2 && lead <= 0xdf) continuation = 1;
		else if (lead === 0xe0) {
			continuation = 2;
			low = 0xa0;
		} else if (lead === 0xed) {
			continuation = 2;
			high = 0x9f;
		} else if (lead >= 0xe1 && lead <= 0xef) continuation = 2;
		else if (lead === 0xf0) {
			continuation = 3;
			low = 0x90;
		} else if (lead === 0xf4) {
			continuation = 3;
			high = 0x8f;
		} else if (lead >= 0xf1 && lead <= 0xf3) continuation = 3;
		else return false;
		if (index + continuation >= length) return false;
		const second = bytes[index + 1] as number;
		if (second < low || second > high) return false;
		for (let offset = 2; offset <= continuation; offset++) {
			const next = bytes[index + offset] as number;
			if (next < 0x80 || next > 0xbf) return false;
		}
		index += continuation + 1;
	}
	return true;
}
