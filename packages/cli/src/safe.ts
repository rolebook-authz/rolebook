/** Code point ranges that must never reach a terminal raw. */
const C0: readonly (readonly [number, number])[] = [[0x00, 0x1f]];
const RAW: readonly (readonly [number, number])[] = [
	[0x7f, 0x9f], // DEL and the C1 controls
	[0x61c, 0x61c], // Arabic letter mark
	[0x200e, 0x200f], // left-to-right and right-to-left marks
	[0x202a, 0x202e], // embeddings and overrides
	[0x2066, 0x2069], // isolates
	[0x200b, 0x200d], // zero-width space, non-joiner and joiner
	[0x2028, 0x2029], // line and paragraph separators
	[0x2060, 0x2064], // word joiner and invisible operators
	[0x206a, 0x206f], // deprecated format controls
	[0xfeff, 0xfeff], // zero-width no-break space
	[0xe0000, 0xe007f], // tag characters, which can hide text from a reader
	[0x00ad, 0x00ad], // soft hyphen
	[0x180e, 0x180e], // Mongolian vowel separator
	[0xfe00, 0xfe0f], // variation selectors
	[0xfff9, 0xfffb], // interlinear annotation controls
	[0xe0100, 0xe01ef], // variation selectors supplement
];

/** A character class built from code points, so no control character sits in this source file. */
function characterClass(ranges: readonly (readonly [number, number])[]): RegExp {
	const hex = (code: number) => `\\u{${code.toString(16)}}`;
	return new RegExp(`[${ranges.map(([from, to]) => `${hex(from)}-${hex(to)}`).join("")}]`, "gu");
}

/**
 * C0 and C1 controls, DEL, and the Unicode direction controls. Printed raw, they can erase or
 * forge lines in a terminal, or reorder what a reader sees.
 */
const CONTROLS = characterClass([...C0, ...RAW]);

/** The controls JSON.stringify leaves unescaped: it already escapes C0 inside strings. */
const RAW_IN_JSON = characterClass(RAW);

/** Text for a terminal: every control is shown as a visible \u{…} escape instead of acting. */
export function safeText(text: string): string {
	return text.replace(CONTROLS, (char) => `\\u{${(char.codePointAt(0) as number).toString(16)}}`);
}

/**
 * JSON text with the same controls written as JSON escapes. It parses to the same value as
 * JSON.stringify, which leaves C1, DEL and the direction controls raw. The C0 characters left raw
 * by JSON.stringify are only its indentation.
 */
export function safeJson(value: unknown, indent?: number): string {
	return JSON.stringify(value, null, indent).replace(RAW_IN_JSON, (char) =>
		// One \\u escape per UTF-16 unit, so a tag character becomes its surrogate pair.
		[...Array(char.length).keys()]
			.map((index) => `\\u${char.charCodeAt(index).toString(16).padStart(4, "0")}`)
			.join(""),
	);
}
