import { mutationJournalSchema } from "./mutation-journal.js";
import {
	assertIdentifierPart,
	existingTableShapeSql,
	quoteIdentifier,
	type ResourceSharingMigration,
} from "./schema.js";

/** Idempotent, schema-validating migration steps for applyPostgresMigrations; never auto-run. */
export function createProtectedWriteMigrations(options: {
	readonly tablePrefix: string;
}): readonly ResourceSharingMigration[] {
	const prefix = options.tablePrefix;
	assertIdentifierPart(prefix);
	const receipt = `${prefix}_receipt_v1`;
	const outbox = `${prefix}_outbox_v1`;
	const quarantine = `${prefix}_dead_v1`;
	const history = `${prefix}_actions_v1`;
	const index = `${prefix}_outbox_pending_idx`;
	for (const name of [receipt, outbox, index, quarantine, history]) assertIdentifierPart(name);
	// Admission is checked under locks held for the entire implicit migration transaction.
	// ONLY avoids descending into an unsupported hierarchy before rejecting it.
	const relationAdmission = `DO $$
DECLARE relation_name text;
DECLARE relation_oid regclass;
BEGIN
 FOR relation_name IN SELECT unnest(ARRAY['${quoteIdentifier(receipt)}','${quoteIdentifier(outbox)}','${quoteIdentifier(quarantine)}','${quoteIdentifier(history)}']::text[]) LOOP
  relation_oid := to_regclass(relation_name);
  IF relation_oid IS NULL THEN CONTINUE; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=relation_oid AND relkind='r' AND relpersistence='p') THEN
   RAISE EXCEPTION 'rolebook journal relation % must be an ordinary permanent table', relation_name;
  END IF;
  EXECUTE format('LOCK TABLE ONLY %s IN ACCESS EXCLUSIVE MODE', relation_oid);
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=relation_oid AND relkind='r' AND relpersistence='p' AND NOT relispartition AND NOT relrowsecurity AND NOT relforcerowsecurity)
   OR EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid=relation_oid OR inhparent=relation_oid)
   OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=relation_oid AND NOT tgisinternal)
   OR EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class=relation_oid) THEN
   RAISE EXCEPTION 'rolebook journal relation % has unsupported inheritance, partition, RLS, trigger or rule state', relation_name;
  END IF;
 END LOOP;
END $$;`;

	const receiptShape = existingTableShapeSql(
		receipt,
		[
			["environment_id", "text", true],
			["scope_id", "text", true],
			["actor_type", "text", true],
			["actor_id", "text", true],
			["idempotency_key", "text", true],
			["operation", "text", true],
			["payload_digest", "text", true],
			["receipt_id", "text", true],
			["result", "jsonb", true],
			["metadata", "jsonb", true],
			["sealed_at", "timestamp with time zone", true],
		],
		["environment_id", "scope_id", "actor_type", "actor_id", "idempotency_key"],
	);
	const outboxShape = existingTableShapeSql(
		outbox,
		[
			["environment_id", "text", true],
			["event_id", "text", true],
			["receipt_id", "text", true],
			["kind", "text", true],
			["payload", "jsonb", true],
			["created_at", "timestamp with time zone", true],
			["claim_generation", "bigint", true],
			["lease_until", "timestamp with time zone", false],
			["delivered_at", "timestamp with time zone", false],
		],
		["environment_id", "event_id"],
		[],
		"claim_generation >= 0",
	);
	const historyShape = existingTableShapeSql(
		history,
		[
			["environment_id", "text", true],
			["event_id", "text", true],
			["generation", "bigint", true],
			["action_id", "text", true],
			["action", "text", true],
			["operator", "jsonb", true],
			["reason", "text", false],
			["recorded_at", "timestamp with time zone", true],
		],
		["environment_id", "event_id", "generation"],
		[],
		"generation > 0",
	);

	const quarantineShape = existingTableShapeSql(
		quarantine,
		[
			["environment_id", "text", true],
			["event_id", "text", true],
			["generation", "bigint", true],
			["reason", "text", true],
			["quarantined_at", "timestamp with time zone", true],
			["requeued_at", "timestamp with time zone", false],
		],
		["environment_id", "event_id"],
		[],
		"generation > 0",
	);
	const quarantineConstraints = `DO $$
DECLARE q regclass := '${quoteIdentifier(quarantine)}'::regclass;
DECLARE o regclass := '${quoteIdentifier(outbox)}'::regclass;
DECLARE qkey smallint[];
DECLARE okey smallint[];
BEGIN
 SELECT array_agg(attnum::smallint ORDER BY array_position(ARRAY['environment_id','event_id'],attname::text)) INTO qkey FROM pg_attribute WHERE attrelid=q AND attname IN ('environment_id','event_id') AND NOT attisdropped;
 SELECT array_agg(attnum::smallint ORDER BY array_position(ARRAY['environment_id','event_id'],attname::text)) INTO okey FROM pg_attribute WHERE attrelid=o AND attname IN ('environment_id','event_id') AND NOT attisdropped;
 IF (SELECT count(*) FROM pg_constraint WHERE conrelid=q AND contype='f') <> 1 OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=q AND contype='f' AND confrelid=o AND conkey=qkey AND confkey=okey AND convalidated AND NOT condeferrable AND confdeltype='a' AND confupdtype='a') THEN RAISE EXCEPTION 'rolebook quarantine foreign key is incompatible'; END IF;
 IF (SELECT count(*) FROM pg_attribute WHERE attrelid=q AND attnum>0 AND NOT attisdropped) <> 6 OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=q AND attnum>0 AND NOT attisdropped AND (attgenerated<>'' OR attidentity<>'' OR atthasdef)) OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=q AND NOT tgisinternal) OR EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class=q) OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=q AND relkind='r' AND NOT relrowsecurity AND NOT relispartition) THEN RAISE EXCEPTION 'rolebook quarantine schema is incompatible'; END IF;
END $$;`;
	const historyConstraints = `DO $$
DECLARE q regclass := '${quoteIdentifier(history)}'::regclass;
DECLARE o regclass := '${quoteIdentifier(outbox)}'::regclass;
DECLARE qkey smallint[];
DECLARE okey smallint[];
BEGIN
 SELECT array_agg(attnum::smallint ORDER BY array_position(ARRAY['environment_id','event_id'],attname::text)) INTO qkey FROM pg_attribute WHERE attrelid=q AND attname IN ('environment_id','event_id') AND NOT attisdropped;
 SELECT array_agg(attnum::smallint ORDER BY array_position(ARRAY['environment_id','event_id'],attname::text)) INTO okey FROM pg_attribute WHERE attrelid=o AND attname IN ('environment_id','event_id') AND NOT attisdropped;
 IF (SELECT count(*) FROM pg_constraint WHERE conrelid=q AND contype='f') <> 1 OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=q AND contype='f' AND confrelid=o AND conkey=qkey AND confkey=okey AND convalidated AND NOT condeferrable AND confdeltype='a' AND confupdtype='a') THEN RAISE EXCEPTION 'rolebook operator history foreign key is incompatible'; END IF;
 IF (SELECT count(*) FROM pg_attribute WHERE attrelid=q AND attnum>0 AND NOT attisdropped) <> 8 OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=q AND attnum>0 AND NOT attisdropped AND (attgenerated<>'' OR attidentity<>'' OR atthasdef)) OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=q AND NOT tgisinternal) OR EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class=q) OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=q AND relkind='r' AND NOT relrowsecurity AND NOT relispartition) THEN RAISE EXCEPTION 'rolebook operator history schema is incompatible'; END IF;
END $$;`;

	const constraints = `DO $$
DECLARE receipt_relation regclass := '${quoteIdentifier(receipt)}'::regclass;
DECLARE outbox_relation regclass := '${quoteIdentifier(outbox)}'::regclass;
DECLARE receipt_key smallint[];
DECLARE outbox_key smallint[];
BEGIN
 SELECT array_agg(attnum::smallint ORDER BY array_position(ARRAY['environment_id', 'receipt_id'], attname::text)) INTO receipt_key FROM pg_attribute WHERE attrelid = receipt_relation AND attname IN ('environment_id', 'receipt_id') AND NOT attisdropped;
 SELECT array_agg(attnum::smallint ORDER BY array_position(ARRAY['environment_id', 'receipt_id'], attname::text)) INTO outbox_key FROM pg_attribute WHERE attrelid = outbox_relation AND attname IN ('environment_id', 'receipt_id') AND NOT attisdropped;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_index i ON i.indexrelid = c.conindid WHERE c.conrelid = receipt_relation AND c.contype = 'u' AND c.conkey = receipt_key AND c.convalidated AND NOT c.condeferrable AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate) THEN RAISE EXCEPTION 'rolebook receipt unique identity is incompatible'; END IF;
 IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = receipt_relation AND contype = 'f') OR
 (SELECT count(*) FROM pg_constraint WHERE conrelid = outbox_relation AND contype = 'f') <> 1 OR
 NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = outbox_relation AND contype = 'f' AND confrelid = receipt_relation AND conkey = outbox_key AND confkey = receipt_key AND convalidated AND NOT condeferrable AND confdeltype = 'a' AND confupdtype = 'a') THEN RAISE EXCEPTION 'rolebook journal foreign keys are incompatible'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = outbox_relation AND a.attname = 'created_at' AND pg_get_expr(d.adbin, d.adrelid) = 'clock_timestamp()') OR
 NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = outbox_relation AND a.attname = 'claim_generation' AND pg_get_expr(d.adbin, d.adrelid) = '0') THEN RAISE EXCEPTION 'rolebook outbox defaults are incompatible'; END IF;
END $$;`;
	const create = mutationJournalSchema(prefix)
		.replaceAll("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
		.replace("CREATE INDEX ON", `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(index)} ON`);
	return Object.freeze([
		Object.freeze({
			name: `protected-writes:${prefix}:v1:quarantine-v1:relation-admission-v1:operator-history-v1`,
			sql: `${relationAdmission}\n${receiptShape}\n${outboxShape}\n${quarantineShape}\n${historyShape}\n${create}\n${relationAdmission}\n${receiptShape}\n${outboxShape}\n${quarantineShape}\n${historyShape}\n${constraints}\n${quarantineConstraints}\n${historyConstraints}`,
		}),
	]);
}
