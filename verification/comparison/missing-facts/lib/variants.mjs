/** Every form of the question, in the order of the tables: its ID, library and what guards the facts. */
export const VARIANTS = [
	["rolebook/unguarded", "Rolebook", "unguarded"],
	["rolebook/guarded", "Rolebook", "`exists` guards"],
	["casbin/unguarded", "Casbin", "unguarded"],
	["casbin/guarded", "Casbin", "`!= null` guards"],
	["cedar/unguarded", "Cedar", "unguarded"],
	["cedar/guarded", "Cedar", "`has` guards"],
	["cedar/unguarded/schema", "Cedar", "unguarded, schema on the request"],
	["cedar/guarded/schema", "Cedar", "`has` guards, schema on the request"],
	["casl/unguarded", "CASL", "unguarded"],
	["casl/guarded", "CASL", "`$exists` and `$ne` guards"],
	["cerbos/unguarded/default", "Cerbos", "unguarded"],
	["cerbos/guarded/default", "Cerbos", "`has()` guards"],
	["cerbos/unguarded/strict", "Cerbos", "unguarded, strict evaluation"],
	["cerbos/guarded/strict", "Cerbos", "`has()` guards, strict evaluation"],
	["cerbos/unguarded/schema", "Cerbos", "unguarded, schema enforced"],
	["cerbos/guarded/schema", "Cerbos", "`has()` guards, schema enforced"],
].map(([id, library, form]) => ({ id, library, form }));
