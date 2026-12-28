// A small template tag. Every value is escaped unless it is markup from this same tag.
const ESCAPES: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};

export class Markup {
	constructor(readonly text: string) {}
	toString(): string {
		return this.text;
	}
}

type Value = Markup | string | number | false | undefined | readonly Value[];

function render(value: Value): string {
	if (value === false || value === undefined) return "";
	if (value instanceof Markup) return value.text;
	if (typeof value === "object") return value.map(render).join("");
	return String(value).replace(/[&<>"']/g, (character) => ESCAPES[character] ?? "");
}

export function html(strings: TemplateStringsArray, ...values: readonly Value[]): Markup {
	return new Markup(
		strings.reduce((text, part, index) => text + render(values[index - 1]) + part, ""),
	);
}

export const json = (value: unknown): string => JSON.stringify(value, null, 2);
