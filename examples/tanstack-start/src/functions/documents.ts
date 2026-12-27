import { createServerFn } from "@tanstack/react-start";
import { readDocument } from "../server/documents.server.ts";
import { getRuntime } from "../server/runtime.server.ts";
import { serverOnly } from "../server/server-only.server.ts";
import type { DocumentAnswer, PeopleAnswer } from "../shared/answers.ts";
import { DOCUMENT_ACTIONS, DOCUMENT_TYPE } from "../shared/document.ts";
import { admission } from "./admission.ts";

/** The input is a browser's claim: its shape is checked here, its access inside the handler. */
function documentInput(input: unknown): { readonly id: string } {
	const id = typeof input === "object" && input !== null && "id" in input ? input.id : undefined;
	// An unusable ID becomes one that no document has, and is answered like any other.
	return { id: typeof id === "string" ? id : "" };
}

export const getDocument = createServerFn({ method: "GET" })
	.middleware([admission])
	.validator(documentInput)
	.handler(async ({ context, data }): Promise<DocumentAnswer> => {
		serverOnly("server-only:get-document");
		if (!context.admission.admitted) return { status: "refused", reason: context.admission.reason };
		const document = await readDocument(getRuntime(), context.admission.tenant, data.id);
		return document === undefined ? { status: "not_found" } : { status: "ok", document };
	});

/** The organization's people, for whoever may share this document. */
export const getPeople = createServerFn({ method: "GET" })
	.middleware([admission])
	.validator(documentInput)
	.handler(async ({ context, data }): Promise<PeopleAnswer> => {
		serverOnly("server-only:get-people");
		if (!context.admission.admitted) return { status: "refused", reason: context.admission.reason };
		const { tenant } = context.admission;
		const { directory, sharing } = getRuntime();
		if (data.id === "") return { status: "not_found" };
		const access = await sharing.forTenant(tenant).authorize({
			resource: { type: DOCUMENT_TYPE, id: data.id },
			action: DOCUMENT_ACTIONS.members,
		});
		if (!access.allowed) return { status: "not_found" };
		return { status: "ok", people: directory.peopleIn(tenant.tenantId) };
	});
