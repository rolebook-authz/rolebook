import type { ReactNode } from "react";

function Notice(props: { readonly title: string; readonly children: ReactNode }) {
	return (
		<section className="notice" aria-labelledby="notice-title">
			<h1 id="notice-title">{props.title}</h1>
			{props.children}
		</section>
	);
}

/** Shown for a missing document and for one the viewer may not read. It does not say which. */
export function NotShared(props: { readonly onCheckAgain: () => void }) {
	return (
		<Notice title="This document isn’t available to you">
			<p>It may not exist, or its owner hasn’t shared it with you in this organization.</p>
			<button type="button" onClick={props.onCheckAgain}>
				Check again
			</button>
		</Notice>
	);
}

export function NoOrganization() {
	return (
		<Notice title="Choose an organization">
			<p>
				You are no longer in the organization you were working in. If you belong to another one,
				pick it above.
			</p>
		</Notice>
	);
}

export function NotFoundPage() {
	return (
		<main>
			<Notice title="Page not found">
				<p>
					<a href="/">Go to your documents</a>
				</p>
			</Notice>
		</main>
	);
}
