use rolebook::*;
use serde_json::Value;
fn client(case: &str, actor: &str, attempts: u8) -> Option<Client> {
    let base = std::env::var("ROLEBOOK_TEST_URL").ok()?;
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        HeaderValue::from_str(&format!("Bearer token-{actor}")).unwrap(),
    );
    Some(
        Client::builder(format!("{base}/rust-{case}"))
            .headers(headers)
            .max_attempts(attempts)
            .build()
            .unwrap(),
    )
}
fn resource() -> ResourceRef {
    ResourceRef::new("project", "project_2")
}
fn user(id: &str) -> ResourceRef {
    ResourceRef::new("user", id)
}
fn input(key: &str) -> MutationInput {
    MutationInput {
        resource: resource(),
        idempotency_key: key.into(),
    }
}
fn expiry() -> Timestamp {
    Timestamp::parse("2025-01-02T00:00:00Z").unwrap()
}
fn membership_expiry() -> Timestamp {
    Timestamp::parse("2025-01-03T00:00:00Z").unwrap()
}
fn applied(result: MutationResult) {
    assert!(
        matches!(result, MutationResult::Applied { .. }),
        "unexpected result {result:?}"
    );
}
#[tokio::test]
async fn full_workflow() {
    let Some(c) = client("workflow", "owner", 1) else {
        return;
    };
    assert!(c.authorize(&resource(), "read").await.unwrap().is_allowed());
    applied(
        c.grant_role(input("grant"), user("viewer"), "viewer", None)
            .await
            .unwrap(),
    );
    applied(
        c.change_role(
            input("set-expiry"),
            user("viewer"),
            "viewer",
            Some(ExpiryUpdate::Set(expiry())),
        )
        .await
        .unwrap(),
    );
    let AccessResult::Described(with_expiry) = c.describe_access(&resource()).await.unwrap() else {
        panic!("access denied")
    };
    assert_eq!(with_expiry.members[0].expires_at.as_ref(), Some(&expiry()));
    applied(
        c.change_role(
            input("change"),
            user("viewer"),
            "editor",
            Some(ExpiryUpdate::Clear),
        )
        .await
        .unwrap(),
    );
    let PermissionsResult::Evaluated(permissions) = c.permissions(&resource()).await.unwrap()
    else {
        panic!("permissions denied")
    };
    assert!(permissions.allowed["read"]);
    let AccessResult::Described(access) = c.describe_access(&resource()).await.unwrap() else {
        panic!("access denied")
    };
    assert_eq!(access.members.len(), 1);
    let AccessDetailsResult::Described(details) =
        c.describe_access_details(&resource()).await.unwrap()
    else {
        panic!("access details denied")
    };
    assert_eq!(details.direct.sharing_revision, access.sharing_revision);
    assert!(details.inherited.is_empty());
    assert!(access.members[0].expires_at.is_none());
    assert!(
        !c.list_accessible("project", "read", 10, None)
            .await
            .unwrap()
            .resources
            .is_empty()
    );
    let AuditResult::Listed(audit) = c.audit_history(&resource(), 10, None).await.unwrap() else {
        panic!("audit denied")
    };
    assert!(audit.events.len() >= 2);
    let IssueInvitationOutcome::Issued { invitation, .. } = c
        .issue_invitation(
            input("invite"),
            Recipient::Subject {
                subject: user("invitee"),
            },
            "viewer",
            expiry(),
            Some(membership_expiry()),
        )
        .await
        .unwrap()
    else {
        panic!("issuance failed")
    };
    assert!(matches!(
        c.issue_invitation(
            input("invite"),
            Recipient::Subject {
                subject: user("invitee")
            },
            "viewer",
            expiry(),
            Some(membership_expiry())
        )
        .await
        .unwrap(),
        IssueInvitationOutcome::AlreadyApplied { .. }
    ));
    let recipient = client("workflow", "invitee", 1).unwrap();
    applied(
        recipient
            .accept_invitation(input("accept"), invitation.token)
            .await
            .unwrap(),
    );
    let AccessResult::Described(accepted) = c.describe_access(&resource()).await.unwrap() else {
        panic!("access denied")
    };
    let member = accepted
        .members
        .iter()
        .find(|member| member.subject == user("invitee"))
        .unwrap();
    assert_eq!(member.expires_at.as_ref(), Some(&membership_expiry()));
    let IssueInvitationOutcome::Issued { invitation, .. } = c
        .issue_invitation(
            input("invite2"),
            Recipient::Subject {
                subject: user("editor"),
            },
            "viewer",
            expiry(),
            None,
        )
        .await
        .unwrap()
    else {
        panic!("issuance failed")
    };
    applied(
        c.revoke_invitation(input("revoke-invitation"), invitation.id)
            .await
            .unwrap(),
    );
    applied(
        c.transfer_ownership(input("transfer"), user("invitee"), Some("viewer".into()))
            .await
            .unwrap(),
    );
    applied(
        recipient
            .revoke_member(input("revoke"), user("viewer"))
            .await
            .unwrap(),
    );
    assert!(
        !client("workflow", "outsider", 1)
            .unwrap()
            .authorize(&resource(), "read")
            .await
            .unwrap()
            .is_allowed()
    );
}
#[tokio::test]
async fn lost_committed_responses() {
    let Some(c) = client("lost-grant", "owner", 2) else {
        return;
    };
    assert!(matches!(
        c.grant_role(input("intent"), user("viewer"), "viewer", None)
            .await
            .unwrap(),
        MutationResult::AlreadyApplied { .. }
    ));
    let c = client("lost-invite", "owner", 2).unwrap();
    assert!(matches!(
        c.issue_invitation(
            input("intent"),
            Recipient::Subject {
                subject: user("invitee")
            },
            "viewer",
            expiry(),
            None
        )
        .await
        .unwrap(),
        IssueInvitationOutcome::AlreadyApplied { .. }
    ));
    let stats = stats().await;
    for name in ["rust-lost-grant", "rust-lost-invite"] {
        assert_eq!(stats[name]["count"], 2);
        assert_eq!(stats[name]["hashes"][0], stats[name]["hashes"][1]);
    }
}
async fn stats() -> Value {
    let url = std::env::var("ROLEBOOK_TEST_URL").unwrap();
    let raw = reqwest::get(format!("{url}/_stats"))
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    serde_json::from_slice(&raw).unwrap()
}
#[tokio::test]
async fn transport_boundaries() {
    let Some(c) = client("redirect", "owner", 3) else {
        return;
    };
    assert!(matches!(
        c.authorize(&resource(), "read").await,
        Err(Error::Http { status: 307, .. })
    ));
    assert!(matches!(
        client("malformed", "owner", 3)
            .unwrap()
            .authorize(&resource(), "read")
            .await,
        Err(Error::Protocol(_))
    ));
    assert!(matches!(
        client("unavailable", "owner", 3)
            .unwrap()
            .authorize(&resource(), "read")
            .await,
        Err(Error::Http { status: 503, .. })
    ));
    let stats = stats().await;
    for (name, count) in [
        ("rust-redirect", 1),
        ("rust-malformed", 1),
        ("rust-unavailable", 3),
    ] {
        assert_eq!(stats[name]["count"], count);
        let hashes = stats[name]["hashes"].as_array().unwrap();
        assert!(hashes.iter().all(|h| h == &hashes[0]));
    }
    assert!(stats.get("redirect-target").is_none());
}

#[tokio::test]
async fn real_handler_listing_unavailability_is_typed() {
    let Some(c) = client("nopages", "owner", 1) else {
        return;
    };
    match c.list_accessible("project", "read", 10, None).await {
        Err(Error::AccessListingUnavailable { status, reason, .. }) => {
            assert_eq!(status, 503);
            assert_eq!(reason, "capability_missing");
        }
        other => panic!("expected AccessListingUnavailable, got {other:?}"),
    }
    let Some(c) = client("pages", "owner", 1) else {
        return;
    };
    assert!(
        c.list_accessible("project", "read", 10, None)
            .await
            .unwrap()
            .exhausted
    );
}

#[tokio::test]
async fn explain_against_real_handler() {
    let Some(c) = client("inspect-explain", "owner", 1) else {
        return;
    };
    let project = ResourceRef::new("project", "project_1");
    let viewer = user("viewer");
    let outsider = user("outsider");

    let ExplainResult::Explained(explanation) = c
        .explain(&project, "read", Some(&viewer), None)
        .await
        .unwrap()
    else {
        panic!("expected Explained")
    };
    assert_eq!(explanation.target, viewer);
    assert_eq!(explanation.decision.code, InspectionDecisionCode::Allowed);
    assert!(explanation.decision.allowed);

    let hidden = ExplainResult::Refused(InspectionFailureCode::NotFoundOrDenied);
    // A denied inspector, an unavailable target, and a disabled instance answer alike.
    assert_eq!(
        client("inspect-explain", "editor", 1)
            .unwrap()
            .explain(&project, "read", None, None)
            .await
            .unwrap(),
        hidden
    );
    assert_eq!(
        c.explain(&project, "read", Some(&outsider), None)
            .await
            .unwrap(),
        hidden
    );
    assert_eq!(
        client("explain-disabled", "owner", 1)
            .unwrap()
            .explain(&project, "read", None, None)
            .await
            .unwrap(),
        hidden
    );

    assert_eq!(
        c.explain(&project, "delete", None, None).await.unwrap(),
        ExplainResult::Refused(InspectionFailureCode::InvalidRequest)
    );
    assert_eq!(
        client("inspect-limited-explain", "owner", 1)
            .unwrap()
            .explain(&project, "read", None, None)
            .await
            .unwrap(),
        ExplainResult::Refused(InspectionFailureCode::RateLimited)
    );
    assert_eq!(
        client("inspect-auditfail-explain", "owner", 3)
            .unwrap()
            .explain(&project, "read", None, None)
            .await
            .unwrap(),
        ExplainResult::Refused(InspectionFailureCode::InspectionUnavailable)
    );

    let large_field = "a".repeat(9000);
    assert!(matches!(
        c.explain(&project, "read", None, Some(&large_field)).await,
        Err(Error::Http {
            status: 413,
            code: WireErrorCode::PayloadTooLarge,
            ..
        })
    ));
    assert!(matches!(
        client("inspect-explain", "invalid", 1)
            .unwrap()
            .explain(&project, "read", None, None)
            .await,
        Err(Error::Http { status: 401, .. })
    ));

    let stats = stats().await;
    // The 503 was not retried although the client allows three attempts.
    assert_eq!(stats["rust-inspect-auditfail-explain"]["count"], 1);
}

#[tokio::test]
async fn conditional_replay_after_revision_changes() {
    let Some(c) = client("conditional", "owner", 1) else {
        return;
    };
    let PermissionsResult::Evaluated(snapshot) = c.permissions(&resource()).await.unwrap() else {
        panic!("permissions denied")
    };
    let revision = &snapshot.sharing_revision;
    let grant = |key, id| Command::GrantRole {
        input: input(key),
        subject: user(id),
        role: "viewer".into(),
        expires_at: None,
    };
    let MutationResult::Applied {
        sharing_revision, ..
    } = c
        .execute_if_unchanged(grant("grant", "viewer"), revision)
        .await
        .unwrap()
    else {
        panic!("grant failed")
    };
    assert_ne!(&sharing_revision, revision);
    assert!(
        matches!(c.execute_if_unchanged(grant("grant","viewer"),revision).await.unwrap(),
        MutationResult::AlreadyApplied{sharing_revision:replayed} if replayed==sharing_revision)
    );
    assert!(matches!(
        c.execute_if_unchanged(grant("new", "invitee"), revision)
            .await
            .unwrap(),
        MutationResult::Refused(MutationFailureCode::SharingRevisionChanged)
    ));
}

#[tokio::test]
async fn leave_and_replay_after_losing_access() {
    for case in ["leave", "conditional-leave"] {
        let Some(c) = client(case, "viewer", 1) else {
            return;
        };
        let resource = ResourceRef::new("project", "project_1");
        let PermissionsResult::Evaluated(snapshot) = c.permissions(&resource).await.unwrap() else {
            panic!("permissions denied")
        };
        let leave = |key: &str| Command::Leave {
            input: MutationInput {
                resource: resource.clone(),
                idempotency_key: key.into(),
            },
        };
        let execute = || async {
            if case == "conditional-leave" {
                c.execute_if_unchanged(leave("saved"), &snapshot.sharing_revision)
                    .await
                    .unwrap()
            } else {
                c.execute(leave("saved")).await.unwrap()
            }
        };
        let MutationResult::Applied {
            sharing_revision, ..
        } = execute().await
        else {
            panic!("leave failed")
        };
        assert!(matches!(execute().await,
            MutationResult::AlreadyApplied { sharing_revision: replayed } if replayed == sharing_revision
        ));
        assert!(matches!(
            c.execute(leave("fresh")).await.unwrap(),
            MutationResult::Refused(MutationFailureCode::NotFoundOrDenied)
        ));
    }
}
