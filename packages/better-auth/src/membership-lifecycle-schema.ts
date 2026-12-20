export function lifecycleTable(pg: boolean) {
	return pg ? '"rolebook_reconciliation"."rblm_rec_lifecycle"' : 'main."rblm_rec_lifecycle"';
}

export function operationTable(pg: boolean) {
	return pg ? '"rolebook_reconciliation"."rblm_rec_operation"' : 'main."rblm_rec_operation"';
}

/** Each operation creates a new immutable audit event. A clear never edits its hold. */
export function lifecycleSchema(pg: boolean): readonly string[] {
	const table = lifecycleTable(pg);
	const text = pg ? 'pg_catalog.text COLLATE pg_catalog."C"' : "TEXT COLLATE BINARY";
	const number = pg ? "pg_catalog.int8" : "INTEGER";
	const operation = operationTable(pg);
	return [
		`CREATE TABLE ${operation} (operation_id ${text} NOT NULL PRIMARY KEY, fingerprint ${text} NOT NULL,job_id ${text} NOT NULL,epoch ${number} NOT NULL CHECK(epoch>=0),
 tenant_id ${text} NOT NULL,subject_id ${text} NOT NULL,approval_key ${text} NOT NULL,
 CHECK(operation_id<>'' AND fingerprint<>'' AND job_id<>'' AND tenant_id<>'' AND subject_id<>'' AND approval_key<>''),UNIQUE(job_id,epoch),UNIQUE(tenant_id,subject_id,epoch,operation_id))${pg ? "" : " STRICT, WITHOUT ROWID"}`,
		...(pg
			? [
					`CREATE TRIGGER rblm_rec_guard BEFORE UPDATE OR DELETE OR TRUNCATE ON ${operation} FOR EACH STATEMENT EXECUTE FUNCTION "rolebook_reconciliation"."rblm_rec_guard"()`,
				]
			: [
					...["UPDATE", "DELETE"].map(
						(event) =>
							`CREATE TRIGGER main.rblm_rec_operation_no_${event.toLowerCase()} BEFORE ${event} ON "rblm_rec_operation" BEGIN SELECT RAISE(ABORT,'immutable lifecycle operation'); END`,
					),
					`CREATE TRIGGER main.rblm_rec_operation_no_replace BEFORE INSERT ON "rblm_rec_operation" WHEN EXISTS (SELECT 1 FROM rblm_rec_operation WHERE operation_id=NEW.operation_id OR (job_id=NEW.job_id AND epoch=NEW.epoch)) BEGIN SELECT RAISE(ABORT,'immutable lifecycle operation'); END`,
				]),
		`CREATE TABLE ${table} (
 tenant_id ${text} NOT NULL,subject_id ${text} NOT NULL,epoch ${number} NOT NULL,
 operation_id ${text} NOT NULL,action ${text} NOT NULL,hold_id ${text},reason ${text},
 actor ${text} NOT NULL,actor_generation ${number} NOT NULL,proof ${text} NOT NULL,
 fingerprint ${text} NOT NULL,recorded_at ${text} NOT NULL,
 CHECK(epoch>0 AND actor_generation>0),
 CHECK(tenant_id<>'' AND subject_id<>'' AND operation_id<>'' AND actor<>'' AND proof<>'' AND fingerprint<>'' AND recorded_at<>''),
 CHECK((action IN ('suspend','clearHold') AND hold_id IS NOT NULL AND hold_id<>'' AND reason IS NOT NULL AND reason<>'')
 OR (action IN ('resume','readmit','retire') AND hold_id IS NULL AND reason IS NULL)),
 PRIMARY KEY (tenant_id,subject_id,epoch),UNIQUE (operation_id))${pg ? "" : " STRICT, WITHOUT ROWID"}`,
		`CREATE UNIQUE INDEX ${pg ? "" : "main."}rblm_rec_lifecycle_one_suspend ON ${pg ? table : "rblm_rec_lifecycle"} (tenant_id,subject_id,hold_id) WHERE ${pg ? "action OPERATOR(pg_catalog.=) 'suspend'::pg_catalog.text" : "action='suspend'"}`,
		...(pg
			? [
					`CREATE TRIGGER rblm_rec_guard BEFORE UPDATE OR DELETE OR TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION "rolebook_reconciliation"."rblm_rec_guard"()`,
				]
			: [
					`CREATE TRIGGER main.rblm_rec_lifecycle_no_replace BEFORE INSERT ON "rblm_rec_lifecycle" WHEN EXISTS (SELECT 1 FROM rblm_rec_lifecycle WHERE operation_id=NEW.operation_id OR (tenant_id=NEW.tenant_id AND subject_id=NEW.subject_id AND (epoch=NEW.epoch OR (action='suspend' AND NEW.action='suspend' AND hold_id=NEW.hold_id)))) BEGIN SELECT RAISE(ABORT,'immutable lifecycle record'); END`,
					...["UPDATE", "DELETE"].map(
						(event) =>
							`CREATE TRIGGER main.rblm_rec_lifecycle_no_${event.toLowerCase()} BEFORE ${event} ON "rblm_rec_lifecycle" BEGIN SELECT RAISE(ABORT,'immutable lifecycle record'); END`,
					),
				]),
	];
}
