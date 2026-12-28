"use client";

import { useRef, useState } from "react";
import type { DocumentView } from "../lib/documents.ts";

const CHOICES = [
	{ id: "atlas", label: "Atlas" },
	{ id: "budget", label: "Budget" },
	{ id: "permits", label: "Permits" },
	{ id: "missing", label: "Missing" },
] as const;

type Answer =
	| { readonly status: "ok"; readonly document: DocumentView }
	| { readonly status: "loading" | "unavailable" | "failed" };

async function load(id: string): Promise<Answer> {
	try {
		const response = await fetch(`/api/documents/${id}`, { cache: "no-store" });
		if (response.status === 404) return { status: "unavailable" };
		if (!response.ok) return { status: "failed" };
		const { document }: { document: DocumentView } = await response.json();
		return { status: "ok", document };
	} catch {
		return { status: "failed" };
	}
}

export function DocumentReader() {
	const [answer, setAnswer] = useState<Answer>();
	const latest = useRef(0);
	const open = async (id: string) => {
		latest.current += 1;
		const request = latest.current;
		// Clear the last document first, so it never stays on the page beside a refusal.
		setAnswer({ status: "loading" });
		const next = await load(id);
		// A slow answer to an earlier press must not replace a newer one.
		if (request === latest.current) setAnswer(next);
	};
	return (
		<>
			<div className="choices">
				{CHOICES.map(({ id, label }) => (
					<button key={id} type="button" onClick={() => void open(id)}>
						{label}
					</button>
				))}
			</div>
			<section aria-live="polite">
				<Result answer={answer} />
			</section>
		</>
	);
}

function Result({ answer }: { readonly answer: Answer | undefined }) {
	if (answer === undefined) return <p>Choose a document.</p>;
	if (answer.status === "ok")
		return (
			<>
				<h2>{answer.document.title}</h2>
				<p>{answer.document.body}</p>
			</>
		);
	if (answer.status === "loading") return <p>Checking…</p>;
	if (answer.status === "failed") return <p>The request failed. Is the server still running?</p>;
	return <p>Not found. A missing document and a forbidden one get the same answer.</p>;
}
