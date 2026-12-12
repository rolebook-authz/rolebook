import { Client } from "pg";

export async function withClient<T>(
	connectionString: string,
	run: (client: Client) => Promise<T>,
): Promise<T> {
	let client: Client;
	try {
		client = new Client({ connectionString });
	} catch {
		// pg's parser error can include the entire input, including credentials.
		throw new Error("Invalid ROLEBOOK_POSTGRES_TEST_URL.");
	}
	try {
		await client.connect();
		return await run(client);
	} finally {
		await client.end();
	}
}

export function inFreshSchema<T>(
	url: string,
	run: (admin: Client, schema: string, reference: Client, candidate: Client) => Promise<T>,
	schema = `qtk_${crypto.randomUUID().replaceAll("-", "")}`,
): Promise<T> {
	if (!/^qtk_[a-f0-9]{32}$/.test(schema)) throw new Error("Unexpected test schema name");
	return withClient(url, async (admin) => {
		await admin.query(`CREATE SCHEMA "${schema}"`);
		// Only the creator reaches this block. Both working clients end before DROP.
		try {
			return await withClient(url, (reference) =>
				withClient(url, (candidate) => run(admin, schema, reference, candidate)),
			);
		} finally {
			await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
		}
	});
}
