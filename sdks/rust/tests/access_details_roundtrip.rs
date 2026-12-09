use rolebook::AccessDetails;
use serde_json::{Value, from_value, json, to_value};

fn round_trip(access: Value) {
    let decoded: AccessDetails = from_value(access.clone()).expect("valid access details decode");
    assert_eq!(
        to_value(decoded).expect("access details reserialize"),
        access,
        "reserialization must not add nulls for omitted optionals or drop present ones"
    );
}

#[test]
fn omitted_optionals_round_trip_without_nulls_including_inherited_rows() {
    let actor = json!({"type": "user", "id": "owner"});
    let created = "2025-01-01T00:00:00.000Z";
    round_trip(json!({"direct": {
        "resource": {"type": "project", "id": "p"},
        "sharingRevision": "1",
        "owner": {"subject": actor, "createdAt": created, "createdBy": actor},
        "members": [{"subject": actor, "role": "editor", "createdAt": created, "createdBy": actor}]
    }, "inherited": [{
        "from": {"type": "folder", "id": "f"},
        "depth": 1,
        "subject": actor,
        "role": "viewer"
    }]}));
}

#[test]
fn present_optionals_round_trip_unchanged() {
    let actor = json!({"type": "user", "id": "owner"});
    let created = "2025-01-01T00:00:00.000Z";
    let expiry = "2025-02-01T00:00:00.000Z";
    round_trip(json!({"direct": {
        "resource": {"type": "project", "id": "p"},
        "sharingRevision": "1",
        "owner": {"subject": actor, "createdAt": created, "createdBy": actor},
        "members": [{
            "subject": actor, "role": "editor", "createdAt": created,
            "createdBy": actor, "expiresAt": expiry
        }],
        "invitations": [{
            "id": "inv-1",
            "recipient": {"type": "subject", "subject": actor},
            "role": "viewer",
            "expiresAt": expiry,
            "membershipExpiresAt": expiry,
            "createdAt": created,
            "createdBy": actor
        }]
    }, "inherited": [{
        "from": {"type": "folder", "id": "f"},
        "depth": 1,
        "subject": actor,
        "role": "viewer",
        "expiresAt": expiry
    }]}));
}

#[test]
fn constructed_some_false_role_flag_fails_serialization() {
    let actor = json!({"type": "user", "id": "owner"});
    let created = "2025-01-01T00:00:00.000Z";
    let mut decoded: AccessDetails = from_value(json!({"direct": {
        "resource": {"type": "project", "id": "p"},
        "sharingRevision": "1",
        "owner": {"subject": actor, "createdAt": created, "createdBy": actor},
        "members": [{"subject": actor, "role": "editor", "createdAt": created, "createdBy": actor}],
        "invitations": [{
            "id": "inv-1",
            "recipient": {"type": "subject", "subject": actor},
            "role": "viewer",
            "expiresAt": created,
            "createdAt": created,
            "createdBy": actor
        }]
    }, "inherited": [{
        "from": {"type": "folder", "id": "f"},
        "depth": 1,
        "subject": actor,
        "role": "viewer"
    }]}))
    .expect("valid access details decode");

    decoded.direct.members[0].role_unavailable = Some(false);
    assert!(
        to_value(&decoded).is_err(),
        "Some(false) on a member must not serialize as invalid false or absent"
    );
    decoded.direct.members[0].role_unavailable = None;

    decoded.direct.invitations.as_mut().expect("invitations")[0].role_unavailable = Some(false);
    assert!(
        to_value(&decoded).is_err(),
        "Some(false) on an invitation must not serialize as invalid false or absent"
    );
    decoded.direct.invitations.as_mut().expect("invitations")[0].role_unavailable = None;

    decoded.inherited[0].role_unavailable = Some(false);
    assert!(
        to_value(&decoded).is_err(),
        "Some(false) on an inherited row must not serialize as invalid false or absent"
    );
}
