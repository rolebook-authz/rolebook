import { DocumentReader } from "./document-reader.tsx";

/** Built ahead of time, so it holds no document. The buttons ask the server for each one. */
export default function Home() {
	return (
		<main>
			<h1>What can Maya read?</h1>
			<p>
				Maya starts with viewer access to Atlas at Studio. The server checks her access each time
				you press a button.
			</p>
			<DocumentReader />
		</main>
	);
}
