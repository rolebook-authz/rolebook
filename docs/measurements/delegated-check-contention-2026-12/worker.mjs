import { parentPort, workerData } from "node:worker_threads";
import { connection } from "./fixture.mjs";
const client = connection(workerData);
parentPort.on("message", async ([kind, id]) => {
	try {
		if (kind === "close") {
			await client.close();
			parentPort.postMessage({});
			parentPort.close();
			return;
		}
		parentPort.postMessage(await client.run(kind, id));
	} catch (error) {
		parentPort.postMessage({ error: error.stack });
	}
});
parentPort.postMessage({ ready: true });
