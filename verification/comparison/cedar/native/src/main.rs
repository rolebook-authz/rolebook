//! Native Cedar on the frozen fixtures. Reads the same policies, schema and cases as the
//! JavaScript lanes, verifies every outcome first, then times two variants of the fresh mix:
//! `fresh` builds entities, hierarchy and request from a plain record; `prebuilt` only evaluates.
//! Usage: companion <fixtures dir> <pairs> <warmups> <requests per run>, or
//! companion <fixtures dir> --parity-only to verify the outcomes and time nothing.
//! Prints one JSON object.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::hint::black_box;
use std::str::FromStr;
use std::time::Instant;

use cedar_policy::{
    Authorizer, Context, Decision, Entities, Entity, EntityId, EntityTypeName, EntityUid,
    PolicySet, Request, Response, RestrictedExpression, Schema,
};
use serde_json::{json, Value};

/// The plain application record, as in lib/records.mjs.
struct Record {
    actor: String,
    limit: i64,
    approver_of: Vec<String>,
    id: String,
    workspace: String,
    amount: i64,
    hold: Option<bool>,
    category: Option<String>,
    case: String,
    expected: &'static str,
    determining: Option<u64>,
}

struct Engine {
    authorizer: Authorizer,
    policies: PolicySet,
    schema: Schema,
    user: EntityTypeName,
    group: EntityTypeName,
    invoice: EntityTypeName,
    workspace: EntityTypeName,
    action: EntityUid,
}

fn uid(kind: &EntityTypeName, id: &str) -> EntityUid {
    EntityUid::from_type_name_and_id(kind.clone(), EntityId::new(id))
}

impl Engine {
    fn build(&self, record: &Record) -> (Request, Entities) {
        let principal = uid(&self.user, &record.actor);
        let resource = uid(&self.invoice, &record.id);
        let mut facts = HashMap::from([(
            "amount".to_string(),
            RestrictedExpression::new_long(record.amount),
        )]);
        if let Some(hold) = record.hold {
            facts.insert("hold".to_string(), RestrictedExpression::new_bool(hold));
        }
        if let Some(category) = &record.category {
            facts.insert(
                "category".to_string(),
                RestrictedExpression::new_string(category.clone()),
            );
        }
        let actor = Entity::new(
            principal.clone(),
            HashMap::from([(
                "approvalLimit".to_string(),
                RestrictedExpression::new_long(record.limit),
            )]),
            record
                .approver_of
                .iter()
                .map(|id| uid(&self.group, &format!("approvers-{id}")))
                .collect(),
        )
        .expect("principal entity");
        let invoice = Entity::new(
            resource.clone(),
            facts,
            HashSet::from([uid(&self.workspace, &record.workspace)]),
        )
        .expect("resource entity");
        let entities = Entities::from_entities([actor, invoice], Some(&self.schema))
            .expect("entities conform to the schema");
        let request = Request::new(
            principal,
            self.action.clone(),
            resource,
            Context::empty(),
            Some(&self.schema),
        )
        .expect("request conforms to the schema");
        (request, entities)
    }

    fn decide(&self, request: &Request, entities: &Entities) -> &'static str {
        outcome(
            &self
                .authorizer
                .is_authorized(request, &self.policies, entities),
        )
    }
}

/// For this fixture only, a determining policy on a deny is a forbid.
fn outcome(response: &Response) -> &'static str {
    let diagnostics = response.diagnostics();
    if diagnostics.errors().next().is_some() {
        return "EVALUATION_ERROR";
    }
    match (response.decision(), diagnostics.reason().next().is_some()) {
        (Decision::Allow, _) => "ALLOWED",
        (Decision::Deny, true) => "EXPLICIT_DENY",
        (Decision::Deny, false) => "NOT_GRANTED",
    }
}

fn record(cases: &Value, spec: &Value, id: String) -> Record {
    let field = |name: &str| spec.get(name).unwrap_or(&cases["defaults"][name]);
    let text = |value: &Value| value.as_str().expect("string").to_string();
    Record {
        actor: text(&cases["actor"]),
        limit: field("limit").as_i64().expect("limit"),
        approver_of: field("approverOf")
            .as_array()
            .expect("approverOf")
            .iter()
            .map(text)
            .collect(),
        id,
        workspace: text(field("workspace")),
        amount: field("amount").as_i64().expect("amount"),
        hold: field("hold").as_bool(),
        category: spec.get("category").map(text),
        case: text(&spec["id"]),
        expected: match spec["expect"].as_str() {
            Some("allow") => "ALLOWED",
            Some("no-grant") => "NOT_GRANTED",
            Some("explicit-deny") => "EXPLICIT_DENY",
            other => panic!("unknown expectation {other:?}"),
        },
        determining: spec.get("determining").and_then(Value::as_u64),
    }
}

/// The run average in nanoseconds, then every request in tenths of a microsecond.
fn observe(engine: &Engine, records: &[Record], prebuilt: bool) -> Value {
    let built: Vec<_> = records.iter().map(|each| engine.build(each)).collect();
    let answer = |index: usize| {
        if prebuilt {
            let (request, entities) = &built[index];
            engine.decide(black_box(request), black_box(entities))
        } else {
            let (request, entities) = engine.build(black_box(&records[index]));
            engine.decide(&request, &entities)
        }
    };
    let mut outcomes = Vec::with_capacity(records.len() * 2);
    let mut latencies = Vec::with_capacity(records.len());
    let start = Instant::now();
    for index in 0..records.len() {
        outcomes.push(answer(index));
    }
    let total = start.elapsed().as_nanos() as f64;
    for index in 0..records.len() {
        let start = Instant::now();
        let result = answer(index);
        latencies.push((start.elapsed().as_nanos() as f64 / 100.0).round() as u64);
        outcomes.push(result);
    }
    for (index, result) in outcomes.iter().enumerate() {
        assert_eq!(*result, records[index % records.len()].expected);
    }
    json!({ "averageNs": (total / records.len() as f64).round() as u64, "requests": latencies })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let read = |name: &str| {
        std::fs::read_to_string(format!("{}/{name}", args[0])).expect("readable fixture")
    };
    let number = |index: usize| args[index].parse::<usize>().expect("a count");
    let parity_only = args[1] == "--parity-only";
    let (pairs, warmups, per_run) = if parity_only {
        (0, 0, 0)
    } else {
        (number(1), number(2), number(3))
    };
    let cases: Value = serde_json::from_str(&read("cases.json")).expect("cases");
    let (schema, _) = Schema::from_cedarschema_str(&read("schema.cedarschema")).expect("schema");
    let kind = |name: &str| EntityTypeName::from_str(name).expect("entity type");
    let mut verified = 0;
    let mut lanes = BTreeMap::new();
    for (mix_id, mix) in cases["mixes"].as_object().expect("mixes") {
        let policy = mix["policy"].as_str().expect("policy");
        let engine = Engine {
            authorizer: Authorizer::new(),
            policies: PolicySet::from_str(&read(&format!("{policy}.cedar"))).expect("policies"),
            schema: schema.clone(),
            user: kind("User"),
            group: kind("Group"),
            invoice: kind("Invoice"),
            workspace: kind("Workspace"),
            action: EntityUid::from_str(r#"Action::"approve""#).expect("action"),
        };
        let specs = mix["fresh"].as_array().expect("cases");
        for spec in specs {
            let input = record(&cases, spec, "invoice-verify".to_string());
            let (request, entities) = engine.build(&input);
            let response = engine
                .authorizer
                .is_authorized(&request, &engine.policies, &entities);
            assert_eq!(
                outcome(&response),
                input.expected,
                "{mix_id}/{}",
                input.case
            );
            let reason: Vec<String> = response
                .diagnostics()
                .reason()
                .map(ToString::to_string)
                .collect();
            let determining: Vec<String> = input
                .determining
                .iter()
                .map(|index| format!("policy{index}"))
                .collect();
            assert_eq!(reason, determining, "{mix_id}/{}", input.case);
            verified += 2;
        }
        if parity_only {
            continue;
        }
        let records = |run: usize| -> Vec<Record> {
            (0..per_run)
                .map(|index| {
                    record(
                        &cases,
                        &specs[index % specs.len()],
                        format!("invoice-{run}-{index}"),
                    )
                })
                .collect()
        };
        let variants = [("native-fresh", false), ("native-prebuilt", true)];
        for run in 0..warmups {
            for (_, prebuilt) in variants {
                observe(&engine, &records(run), prebuilt);
            }
        }
        let mut arms: BTreeMap<&str, BTreeMap<&str, Vec<Value>>> = BTreeMap::new();
        for iteration in 0..pairs {
            let inputs = records(warmups + iteration);
            let even = iteration % 2 == 0;
            let mut order = variants;
            let mut controls = ["control-1", "control-2"];
            if !even {
                order.reverse();
                controls.reverse();
            }
            let main = order.iter().map(|each| (*each, "main"));
            let control = order
                .iter()
                .flat_map(|each| controls.iter().map(|arm| (*each, *arm)));
            for ((variant, prebuilt), arm) in main.chain(control) {
                arms.entry(variant)
                    .or_default()
                    .entry(arm)
                    .or_default()
                    .push(observe(&engine, &inputs, prebuilt));
            }
        }
        let order: Vec<_> = (0..per_run)
            .map(|index| specs[index % specs.len()]["id"].clone())
            .collect();
        lanes.insert(
            format!("{mix_id}/fresh"),
            json!({ "caseOrder": order, "arms": arms }),
        );
    }
    println!(
        "{}",
        json!({ "cedar": cedar_policy::get_sdk_version().to_string(), "verified": verified, "lanes": lanes })
    );
}
