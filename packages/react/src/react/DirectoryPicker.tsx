import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { SharingResource, SubjectRef } from "../core/scope.js";
import { type DirectoryEntry, useSharingContext } from "./context.js";

/**
 * Search the application's directory and pick one entry. Results are a radio group, reachable with
 * Tab and arrow keys, and their count is announced politely by a status region that stays mounted
 * from the first render, so every new count (even an identical one) is announced. A selection
 * exists only while it is
 * visible here: mounting the picker clears any selection its parent still holds, so a choice made
 * in an earlier picker can never be submitted unseen.
 */
export function DirectoryPicker(props: {
	readonly resource: SharingResource;
	readonly purpose: "invite" | "transfer";
	readonly label: string;
	readonly selected: SubjectRef | undefined;
	readonly onSelect: (subject: SubjectRef | undefined) => void;
}): ReactNode {
	const { t, searchDirectory } = useSharingContext();
	const inputId = useId();
	const groupName = useId();
	const [query, setQuery] = useState("");
	const [results, setResults] = useState<readonly DirectoryEntry[] | undefined>(undefined);
	const [failed, setFailed] = useState(false);
	// One per completed search: keys the status text, so an identical count is announced again.
	const [searches, setSearches] = useState(0);
	const controller = useRef<AbortController | undefined>(undefined);
	useEffect(() => () => controller.current?.abort(), []);
	useEffect(() => {
		if (props.selected !== undefined) props.onSelect(undefined);
		// Mount only: an inherited selection has no visible result to belong to.
	}, []);
	if (searchDirectory === undefined) return null;

	const search = () => {
		controller.current?.abort();
		const current = new AbortController();
		controller.current = current;
		setFailed(false);
		let pending: Promise<readonly DirectoryEntry[]>;
		try {
			pending = Promise.resolve(
				searchDirectory(query, {
					resource: props.resource,
					purpose: props.purpose,
					signal: current.signal,
				}),
			);
		} catch (error) {
			pending = Promise.reject(error);
		}
		pending.then(
			(entries) => {
				if (controller.current !== current) return;
				setResults(Object.freeze([...entries]));
				setSearches((count) => count + 1);
				props.onSelect(undefined);
			},
			() => {
				if (controller.current !== current) return;
				// The results disappear, so must any choice made among them: a recipient is only ever
				// one the user can see. An obsolete search (aborted or overtaken) clears nothing.
				setResults(undefined);
				setFailed(true);
				props.onSelect(undefined);
			},
		);
	};

	const key = (subject: SubjectRef) => `${subject.type}\u0000${subject.id}`;
	return (
		<div data-rolebook-directory="">
			<label htmlFor={inputId}>{props.label}</label>
			<input
				id={inputId}
				type="search"
				value={query}
				autoComplete="off"
				onChange={(event) => setQuery(event.currentTarget.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						search();
					}
				}}
			/>
			<button type="button" onClick={search}>
				{t("invite.searchButton")}
			</button>
			{failed ? <p role="alert">{t("error.generic")}</p> : null}
			{/* Always mounted: a live region inserted together with its text is often not announced. */}
			<output
				aria-live="polite"
				aria-atomic="true"
				data-rolebook-search-status=""
				className={
					results !== undefined && results.length === 0 ? undefined : "rolebook-visually-hidden"
				}
			>
				{results === undefined ? null : (
					<span key={searches}>
						{results.length === 0
							? t("invite.noResults")
							: t("invite.resultCount", { count: results.length })}
					</span>
				)}
			</output>
			{results === undefined || results.length === 0 ? null : (
				<fieldset>
					<legend>{t("invite.results")}</legend>
					{results.map((entry, index) => {
						// The DOM id is positional: the subject key holds a NUL separator, which no CSS
						// selector or IDREF-based tool can match, so the label would not resolve.
						const id = `${groupName}-option-${index}`;
						return (
							<div key={key(entry.subject)}>
								<input
									type="radio"
									id={id}
									name={groupName}
									checked={
										props.selected !== undefined && key(props.selected) === key(entry.subject)
									}
									onChange={() =>
										props.onSelect({ type: entry.subject.type, id: entry.subject.id })
									}
								/>
								<label htmlFor={id}>
									{entry.label}
									{entry.detail === undefined ? null : <span> — {entry.detail}</span>}
								</label>
							</div>
						);
					})}
				</fieldset>
			)}
		</div>
	);
}
