import { createServerFn } from "@tanstack/react-start";
import { readDocument } from "../server/documents.server.ts";
import { getRuntime } from "../server/runtime.server.ts";
import { serverOnly } from "../server/server-only.server.ts";
import type { DocumentAnswer, PeopleAnswer } from "../shared/answers.ts";
import { DOCUMENT_ACTIONS, DOCUMENT_TYPE, isDocumentId } from "../shared/document.ts";
import { admission } from "./admission.ts";

// Both reads carry actor and organization IDs. POST keeps them out of URL logs.
export const getDocument = createServerFn({ method: "POST" })
	.middleware([admission])
	.handler(async ({ context, data }): Promise<DocumentAnswer> => {
		serverOnly("server-only:get-document");
		if (!context.admission.admitted) return { status: "refused", reason: context.admission.reason };
		const document = await readDocument(getRuntime(), context.admission.tenant, data.id);
		return document === undefined ? { status: "not_found" } : { status: "ok", document };
	});

/** The organization's people, for whoever may share this document. */
export const getPeople = createServerFn({ method: "POST" })
	.middleware([admission])
	.handler(async ({ context, data }): Promise<PeopleAnswer> => {
		serverOnly("server-only:get-people");
		if (!context.admission.admitted) return { status: "refused", reason: context.admission.reason };
		const { tenant } = context.admission;
		const { directory, sharing } = getRuntime();
		if (!isDocumentId(data.id)) return { status: "not_found" };
		const access = await sharing.forTenant(tenant).authorize({
			resource: { type: DOCUMENT_TYPE, id: data.id },
			action: DOCUMENT_ACTIONS.members,
		});
		if (!access.allowed) return { status: "not_found" };
		return { status: "ok", people: directory.peopleIn(tenant.tenantId) };
	});
