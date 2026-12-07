import { isValidResult, serializeResult } from "@rolebook/http";
import type {
	DelegatedCheckRequest,
	DelegatedListGrantsRequest,
	DelegatedResolveOutcomeRequest,
	DelegatedIssueRootRequest,
	DelegatedIssueChildRequest,
	DelegatedNarrowRequest,
	DelegatedRevokeRequest,
	SharingOperation,
} from "@rolebook/http";
import type {
	DelegatedDispatchOptions,
	DelegatedAttemptHandle,
	TenantContext,
} from "@rolebook/sharing";
import { safeReport } from "@rolebook/sharing/internal/delegation";
export type { CheckFacts, IssueFacts, DelegatedDispatchOptions } from "@rolebook/sharing";

type DelegatedOperation = Extract<SharingOperation, `sharing.delegated.${string}`>;
export function isDelegatedOperation(op: SharingOperation): op is DelegatedOperation {
	return op.startsWith("sharing.delegated.");
}
function bindMethod<T extends (...args: never[]) => unknown>(method: T, receiver: object): T {
	if (typeof method !== "function") throw new TypeError("Invalid delegated dispatch method");
	return Function.prototype.bind.call(method, receiver) as T;
}

export function createDelegatedDispatch<Tx>(options: DelegatedDispatchOptions<Tx>) {
	const { service, adapter } = options;
	// Bind once so class-based providers keep their receiver and mutable options cannot redirect a request.
	const checkStrict = bindMethod(service.checkStrict, service);
	const strictAdapter = { checkDelegatedStrict: bindMethod(adapter.checkDelegatedStrict, adapter) };
	const issueRoot = bindMethod(service.issueRoot, service);
	const issueChild = bindMethod(service.issueChild, service);
	const narrow = bindMethod(service.narrow, service);
	const revoke = bindMethod(service.revoke, service);
	const listGrants = bindMethod(service.listGrants, service);
	const transaction = bindMethod(options.transaction, options);
	const grantSession = bindMethod(options.grantSession, options);
	const loadCheck = bindMethod(options.loadCheck, options);
	const loadIssue = bindMethod(options.loadIssue, options);
	const loadPolicy = bindMethod(options.loadPolicy, options);
	const protectedWriter = bindMethod(options.protectedWriter, options);
	return async (
		op: DelegatedOperation,
		context: TenantContext,
		input: Readonly<Record<string, unknown>>,
		report?: (error: unknown) => void,
	): Promise<unknown> => {
		try {
			if (op === "sharing.delegated.check") {
				const { dispatch, resource, permission, field } = input as unknown as DelegatedCheckRequest;
				const result = await checkStrict(
					strictAdapter,
					async (tx) => {
						const loaded = await loadCheck(tx, context, resource);
						if (!loaded) {
							const policy = await loadPolicy(tx, context);
							return {
								service,
								policy,
								resource: undefined as never,
								eligible: undefined as never,
								resolveAnchor: undefined as never,
								loadPartyBinding: undefined as never,
								tenantId: context.tenantId,
								trustedActor: context.actor,
								dispatch: { ...dispatch, mode: "delegated", actor: context.actor },
								tuple: {
									resource,
									permission,
									incarnationId: "",
									ancestry: [],
									...(field === undefined ? {} : { field }),
								},
							};
						}
						const { incarnationId, ancestry, ...facts } = loaded;
						return {
							...facts,
							tenantId: context.tenantId,
							trustedActor: context.actor,
							dispatch: { ...dispatch, mode: "delegated", actor: context.actor },
							tuple: {
								resource,
								permission,
								incarnationId,
								ancestry,
								...(field === undefined ? {} : { field }),
							},
						};
					},
					report && { onInternalError: report },
				);
				if (result !== null && typeof result === "object") {
					const { allowed, code } = result;
					if (allowed === true && code === "ALLOWED") {
						const { witness } = result;
						if (witness === undefined) return { code };
						const answer = serializeResult(op, { code, witness }, input);
						if (isValidResult(op, answer)) return answer;
					}
					if (allowed === false && (code === "REFUSED" || code === "UNAVAILABLE")) return { code };
				}
				throw new TypeError("Invalid delegated decision");
			}
			if (op === "sharing.delegated.resolveOutcome") {
				const { attemptHandle, intent } = input as unknown as DelegatedResolveOutcomeRequest;
				return await protectedWriter(context).resolveOutcomeForIntent(
					attemptHandle as DelegatedAttemptHandle,
					intent,
				);
			}
			return await transaction(async (tx) => {
				const session = await grantSession(tx);
				const direct = {
					session,
					tenantId: context.tenantId,
					trustedActor: context.actor,
					dispatch: { mode: "direct" } as const,
				};
				switch (op) {
					case "sharing.delegated.issueRoot": {
						const { idempotencyKey, ...request } = input as unknown as DelegatedIssueRootRequest;
						const result = await issueRoot({
							loadAuthority: () => loadIssue(tx, context),
							...direct,
							idempotencyKey,
							request,
						});
						return result.ok ? result : { ok: false, code: result.code };
					}
					case "sharing.delegated.issueChild": {
						const { idempotencyKey, parentGrantId, ...request } =
							input as unknown as DelegatedIssueChildRequest;
						const result = await issueChild({
							loadAuthority: () => loadIssue(tx, context),
							...direct,
							idempotencyKey,
							parentId: parentGrantId,
							request,
						});
						return result.ok ? result : { ok: false, code: result.code };
					}
					case "sharing.delegated.listGrants": {
						const result = await listGrants({
							...direct,
							request: input as unknown as DelegatedListGrantsRequest,
						});
						return result.ok ? result : { ok: false, code: result.code };
					}
					case "sharing.delegated.narrow":
					case "sharing.delegated.revoke": {
						const { grantId, expectedRevision, ...request } =
							input as unknown as DelegatedNarrowRequest;
						const result =
							op === "sharing.delegated.narrow"
								? await narrow({
										...direct,
										grantId,
										expectedRevision,
										request,
										policy: await loadPolicy(tx, context),
									})
								: await revoke({
										...direct,
										grantId: (input as unknown as DelegatedRevokeRequest).grantId,
									});
						return result.ok
							? { ok: true, code: "APPLIED", grantId: result.grant.id }
							: { ok: false, code: result.code };
					}
				}
			});
		} catch (error) {
			safeReport(report, error);
			if (op === "sharing.delegated.check") return { code: "UNAVAILABLE" };
			if (op === "sharing.delegated.resolveOutcome") return { status: "unavailable" };
			return { ok: false, code: "UNAVAILABLE" };
		}
	};
}
export type DelegatedDispatchHandler = ReturnType<typeof createDelegatedDispatch>;
