use rolebook::*;
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

type Captured = Arc<Mutex<Vec<Vec<u8>>>>;
async fn server(
    responses: Vec<(u16, String, Duration)>,
) -> (String, Captured, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let captured = Arc::new(Mutex::new(Vec::new()));
    let copy = captured.clone();
    let task = tokio::spawn(async move {
        for (status, body, delay) in responses {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let mut buf = [0; 4096];
            loop {
                let n = stream.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
                if let Some(end) = raw.windows(4).position(|s| s == b"\r\n\r\n") {
                    let header = String::from_utf8_lossy(&raw[..end]).to_lowercase();
                    let length = header
                        .lines()
                        .find_map(|line| {
                            line.strip_prefix("content-length: ")
                                .and_then(|s| s.parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if raw.len() >= end + 4 + length {
                        break;
                    }
                }
            }
            copy.lock().unwrap().push(raw);
            tokio::time::sleep(delay).await;
            let location = if status == 307 {
                "Location: /followed\r\n"
            } else {
                ""
            };
            let message = format!(
                "HTTP/1.1 {status} status\r\n{location}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(message.as_bytes()).await;
        }
    });
    (url, captured, task)
}
fn resource() -> ResourceRef {
    ResourceRef::new("project", "project_1")
}
fn input() -> MutationInput {
    MutationInput {
        resource: resource(),
        idempotency_key: "saved-intent".into(),
    }
}
const ALLOW: &str = r#"{"allowed":true,"code":"ALLOWED"}"#;
const DETAILS: &str = r#"{"ok":true,"code":"DESCRIBED","access":{"direct":{"resource":{"type":"project","id":"project_1"},"sharingRevision":"7","owner":{"subject":{"type":"user","id":"owner"},"createdAt":"2025-01-01T00:00:00.000Z","createdBy":{"type":"user","id":"owner"}},"members":[{"subject":{"type":"user","id":"editor"},"role":"editor","createdAt":"2025-01-01T00:00:00.000Z","createdBy":{"type":"user","id":"owner"}},{"subject":{"type":"user","id":"viewer"},"role":"legacy","roleUnavailable":true,"createdAt":"2025-01-01T00:00:00.000Z","createdBy":{"type":"user","id":"owner"},"expiresAt":"2025-02-01T00:00:00.000Z"}],"invitations":[{"id":"inv_1","recipient":{"type":"email","email":"a@example.test"},"role":"legacy","roleUnavailable":true,"expiresAt":"2025-02-01T00:00:00.000Z","createdAt":"2025-01-01T00:00:00.000Z","createdBy":{"type":"user","id":"owner"}}]},"inherited":[{"from":{"type":"folder","id":"folder_1"},"depth":1,"subject":{"type":"user","id":"editor"},"role":"viewer"}]}}"#;

#[test]
fn role_unavailable_is_true_only_for_direct_serde_use() {
    // The client's schema validation already rejects `false`; the public types must too when
    // used with serde directly, and `None` must serialize as absent, never as `null`.
    let member = |flag: &str| {
        format!(
            r#"{{"subject":{{"type":"user","id":"viewer"}},"role":"legacy"{flag},"createdAt":"2025-01-01T00:00:00.000Z","createdBy":{{"type":"user","id":"owner"}}}}"#
        )
    };
    let absent: DetailedMember = serde_json::from_str(&member("")).unwrap();
    assert_eq!(absent.role_unavailable, None);
    assert!(
        !serde_json::to_string(&absent)
            .unwrap()
            .contains("roleUnavailable")
    );
    let flagged: DetailedMember =
        serde_json::from_str(&member(r#","roleUnavailable":true"#)).unwrap();
    assert_eq!(flagged.role_unavailable, Some(true));
    assert!(
        serde_json::from_str::<DetailedMember>(&member(r#","roleUnavailable":false"#)).is_err()
    );
    assert!(serde_json::from_str::<DetailedMember>(&member(r#","roleUnavailable":null"#)).is_err());
}

#[tokio::test]
async fn describe_access_details_decodes_flags_dates_and_denial() {
    let (url, requests, task) = server(one(200, DETAILS)).await;
    let client = Client::builder(url).build().unwrap();
    let AccessDetailsResult::Described(access) =
        client.describe_access_details(&resource()).await.unwrap()
    else {
        panic!("details denied")
    };
    assert_eq!(access.direct.members[0].role_unavailable, None);
    assert_eq!(access.direct.members[1].role_unavailable, Some(true));
    assert!(access.direct.members[1].expires_at.is_some());
    assert_eq!(
        access.direct.invitations.as_ref().unwrap()[0].role_unavailable,
        Some(true)
    );
    assert_eq!(access.inherited.len(), 1);
    assert_eq!(access.inherited[0].depth, 1);
    task.await.unwrap();
    {
        let raw = requests.lock().unwrap();
        assert!(String::from_utf8_lossy(&raw[0]).contains("sharing.describeAccessDetails"));
    }
    // A denial is a result, and a flat description has an empty inherited list.
    let (url, _requests, task) =
        server(one(200, r#"{"ok":false,"code":"NOT_FOUND_OR_DENIED"}"#)).await;
    let client = Client::builder(url).build().unwrap();
    assert!(matches!(
        client.describe_access_details(&resource()).await.unwrap(),
        AccessDetailsResult::Denied
    ));
    task.await.unwrap();
    // roleUnavailable: false fails the closed schema, and the flag never validates on the
    // older operation's payload.
    let dirty = DETAILS.replacen(
        r#""role":"editor""#,
        r#""role":"editor","roleUnavailable":false"#,
        1,
    );
    let (url, _requests, task) = server(one(200, &dirty)).await;
    let client = Client::builder(url).build().unwrap();
    assert!(client.describe_access_details(&resource()).await.is_err());
    task.await.unwrap();
    let legacy = r#"{"ok":true,"code":"DESCRIBED","access":{"resource":{"type":"project","id":"project_1"},"sharingRevision":"7","owner":{"subject":{"type":"user","id":"owner"},"createdAt":"2025-01-01T00:00:00.000Z","createdBy":{"type":"user","id":"owner"}},"members":[{"subject":{"type":"user","id":"viewer"},"role":"legacy","roleUnavailable":true,"createdAt":"2025-01-01T00:00:00.000Z","createdBy":{"type":"user","id":"owner"}}]}}"#;
    let (url, _requests, task) = server(one(200, legacy)).await;
    let client = Client::builder(url).build().unwrap();
    assert!(client.describe_access(&resource()).await.is_err());
    task.await.unwrap();
    // An older server's 404 surfaces as UNKNOWN_OPERATION.
    let (url, _requests, task) = server(one(
        404,
        r#"{"error":{"code":"UNKNOWN_OPERATION","message":"Unknown operation"}}"#,
    ))
    .await;
    let client = Client::builder(url).build().unwrap();
    let error = client
        .describe_access_details(&resource())
        .await
        .unwrap_err();
    assert!(
        matches!(
            error,
            Error::Http {
                status: 404,
                code: WireErrorCode::UnknownOperation,
                ..
            }
        ),
        "{error:?}"
    );
    task.await.unwrap();
}
fn one(status: u16, body: &str) -> Vec<(u16, String, Duration)> {
    vec![(status, body.into(), Duration::ZERO)]
}

#[tokio::test]
async fn retries_capture_credentials_and_body_once() {
    let (url, requests, task) = server(vec![
        (502, "lost".into(), Duration::ZERO),
        (
            200,
            r#"{"ok":true,"code":"ALREADY_APPLIED","sharingRevision":"2"}"#.into(),
            Duration::ZERO,
        ),
    ])
    .await;
    let count = Arc::new(AtomicUsize::new(0));
    let n = count.clone();
    let mut configured = HeaderMap::new();
    configured.append("authorization", HeaderValue::from_static("Bearer old"));
    configured.append("authorization", HeaderValue::from_static("Bearer older"));
    configured.insert("x-multi", HeaderValue::from_static("stale"));
    let client = Client::builder(url)
        .headers(configured)
        .max_attempts(2)
        .header_provider(move || {
            n.fetch_add(1, Ordering::SeqCst);
            let mut h = HeaderMap::new();
            h.insert("authorization", HeaderValue::from_static("Bearer stable"));
            h.append("x-multi", HeaderValue::from_static("first"));
            h.append("x-multi", HeaderValue::from_static("second"));
            for (name, value) in [
                ("host", "attacker.invalid"),
                ("content-type", "text/plain"),
                ("accept", "text/plain"),
                ("content-length", "999999"),
                ("transfer-encoding", "chunked"),
            ] {
                h.insert(name, HeaderValue::from_static(value));
            }
            Ok(h)
        })
        .build()
        .unwrap();
    let result = client
        .grant_role(input(), ResourceRef::new("user", "alice"), "viewer", None)
        .await
        .unwrap();
    assert!(matches!(result, MutationResult::AlreadyApplied { .. }));
    task.await.unwrap();
    let raw = requests.lock().unwrap();
    assert_eq!(raw.len(), 2);
    assert_eq!(raw[0], raw[1]);
    let request = String::from_utf8_lossy(&raw[0]);
    let headers = request.split("\r\n\r\n").next().unwrap();
    let lines: Vec<_> = headers.lines().collect();
    assert_eq!(
        lines
            .iter()
            .filter(|line| line.starts_with("authorization:"))
            .count(),
        1
    );
    assert!(lines.contains(&"authorization: Bearer stable"));
    assert!(lines.contains(&"x-multi: first"));
    assert!(lines.contains(&"x-multi: second"));
    assert!(lines.contains(&"content-type: application/json"));
    assert!(lines.contains(&"accept: application/json"));
    for forbidden in [
        "Bearer old",
        "stale",
        "attacker.invalid",
        "text/plain",
        "999999",
        "transfer-encoding:",
    ] {
        assert!(!headers.contains(forbidden));
    }
    assert_eq!(count.load(Ordering::SeqCst), 1);
}
#[tokio::test]
async fn failures_never_authorize_and_do_not_retry() {
    for (status, body, http) in [
        (200, r#"{"allowed":false,"code":"ALLOWED"}"#, false),
        (
            200,
            r#"{"allowed":false,"allowed":true,"code":"ALLOWED"}"#,
            false,
        ),
        (200, "{", false),
        (
            401,
            r#"{"error":{"code":"ALLOWED","message":"secret"}}"#,
            true,
        ),
        (307, "", true),
    ] {
        let (url, requests, task) = server(one(status, body)).await;
        let c = Client::builder(url).max_attempts(3).build().unwrap();
        let err = c.authorize(&resource(), "read").await.unwrap_err();
        if http {
            assert!(
                matches!(err,Error::Http{status:s,code:WireErrorCode::UnexpectedResponse,..} if s==status)
            );
        } else {
            assert!(matches!(err, Error::Protocol(_)));
        }
        task.await.unwrap();
        assert_eq!(requests.lock().unwrap().len(), 1);
    }
}
#[tokio::test]
async fn denial_and_conflict_are_results() {
    let (url, requests, task) = server(vec![
        (
            200,
            r#"{"allowed":false,"code":"FORBIDDEN"}"#.into(),
            Duration::ZERO,
        ),
        (
            200,
            r#"{"ok":false,"code":"CONFLICT"}"#.into(),
            Duration::ZERO,
        ),
    ])
    .await;
    let c = Client::builder(url).max_attempts(3).build().unwrap();
    assert!(!c.authorize(&resource(), "read").await.unwrap().is_allowed());
    assert!(matches!(
        c.revoke_member(input(), ResourceRef::new("user", "alice"))
            .await
            .unwrap(),
        MutationResult::Refused(MutationFailureCode::Conflict)
    ));
    task.await.unwrap();
    assert_eq!(requests.lock().unwrap().len(), 2);
}
#[tokio::test]
async fn invitation_presence_is_command_specific() {
    for body in [
        r#"{"ok":true,"code":"APPLIED","sharingRevision":"2"}"#,
        r#"{"ok":true,"code":"ALREADY_APPLIED","sharingRevision":"2","invitation":{"id":"i","token":"secret"}}"#,
    ] {
        let (url, _, task) = server(one(200, body)).await;
        let c = Client::builder(url).build().unwrap();
        let result = c
            .issue_invitation(
                input(),
                Recipient::Email {
                    email: "a@example.com".into(),
                },
                "viewer",
                Timestamp::parse("2027-01-01T00:00:00Z").unwrap(),
                None,
            )
            .await;
        assert!(matches!(result, Err(Error::Protocol(_))));
        task.await.unwrap();
    }
    let (url,_,task)=server(one(200,r#"{"ok":true,"code":"APPLIED","sharingRevision":"2","invitation":{"id":"i","token":"secret"}}"#)).await;
    let c = Client::builder(url).build().unwrap();
    assert!(matches!(
        c.revoke_member(input(), resource()).await,
        Err(Error::Protocol(_))
    ));
    task.await.unwrap();
}
#[tokio::test]
async fn body_limit_and_timeout() {
    let (url, _, task) = server(one(200, ALLOW)).await;
    let c = Client::builder(url)
        .max_response_bytes(5)
        .max_attempts(3)
        .build()
        .unwrap();
    assert!(matches!(
        c.authorize(&resource(), "read").await,
        Err(Error::Protocol(_))
    ));
    task.await.unwrap();
    let (url, _, task) = server(vec![(200, ALLOW.into(), Duration::from_millis(100))]).await;
    let c = Client::builder(url)
        .timeout(Duration::from_millis(15))
        .build()
        .unwrap();
    assert!(matches!(
        c.authorize(&resource(), "read").await,
        Err(Error::Transport(_))
    ));
    task.abort();
}
fn shared_http() -> rolebook::reqwest::Client {
    let mut defaults = HeaderMap::new();
    defaults.insert("x-shared-client", HeaderValue::from_static("yes"));
    rolebook::reqwest::Client::builder()
        .redirect(rolebook::reqwest::redirect::Policy::none())
        .retry(rolebook::reqwest::retry::never())
        .default_headers(defaults)
        .build()
        .unwrap()
}
#[tokio::test]
async fn injected_http_client_is_used_and_sdk_limits_still_apply() {
    let http = shared_http();
    let (url, requests, task) = server(one(200, ALLOW)).await;
    let mut caller = HeaderMap::new();
    caller.insert("authorization", HeaderValue::from_static("Bearer caller-1"));
    let c = Client::builder(url)
        .http_client(http.clone())
        .headers(caller)
        .build()
        .unwrap();
    assert_eq!(
        c.authorize(&resource(), "read").await.unwrap(),
        Decision::Allowed
    );
    task.await.unwrap();
    let sent = String::from_utf8_lossy(&requests.lock().unwrap()[0]).to_lowercase();
    assert!(sent.contains("x-shared-client: yes"));
    assert!(sent.contains("authorization: bearer caller-1"));
    // The injected client has no timeout of its own: the SDK timeout still bounds the attempt.
    let (url, _, task) = server(vec![(200, ALLOW.into(), Duration::from_millis(500))]).await;
    let c = Client::builder(url)
        .http_client(http.clone())
        .timeout(Duration::from_millis(50))
        .build()
        .unwrap();
    assert!(matches!(
        c.authorize(&resource(), "read").await,
        Err(Error::Transport(_))
    ));
    task.abort();
    let (url, _, task) = server(one(200, ALLOW)).await;
    let c = Client::builder(url)
        .http_client(http)
        .max_response_bytes(5)
        .build()
        .unwrap();
    assert!(matches!(
        c.authorize(&resource(), "read").await,
        Err(Error::Protocol(_))
    ));
    task.await.unwrap();
}
#[tokio::test]
async fn injected_http_client_that_follows_redirects_fails_closed() {
    let (url, requests, task) = server(vec![
        (307, String::new(), Duration::ZERO),
        (200, ALLOW.into(), Duration::ZERO),
    ])
    .await;
    // reqwest's default policy follows redirects; the SDK must not accept the redirected answer.
    let c = Client::builder(url)
        .http_client(rolebook::reqwest::Client::new())
        .build()
        .unwrap();
    assert!(matches!(
        c.authorize(&resource(), "read").await,
        Err(Error::Protocol(_))
    ));
    task.await.unwrap();
    assert_eq!(requests.lock().unwrap().len(), 2);
}
/// The Python, Go and Rust SDKs share one documented default response limit of 4 MiB.
#[tokio::test]
async fn default_body_limit_is_four_mib() {
    const LIMIT: usize = 4 * 1024 * 1024;
    let padded = |len: usize| format!("{}{ALLOW}", " ".repeat(len - ALLOW.len()));
    let (url, _, task) = server(one(200, &padded(LIMIT))).await;
    let c = Client::builder(url).build().unwrap();
    assert_eq!(
        c.authorize(&resource(), "read").await.unwrap(),
        Decision::Allowed
    );
    task.await.unwrap();
    let (url, _, task) = server(one(200, &padded(LIMIT + 1))).await;
    let c = Client::builder(url).build().unwrap();
    assert!(matches!(
        c.authorize(&resource(), "read").await,
        Err(Error::Protocol(_))
    ));
    task.abort();
}
#[tokio::test]
async fn cancellation_stops_backoff_and_future_is_send() {
    fn assert_send<T: Send>(_: T) {}
    fn assert_client<T: Clone + Send + Sync>() {}
    assert_client::<Client>();
    let (url, requests, task) = server(vec![
        (503, "unavailable".into(), Duration::ZERO),
        (200, ALLOW.into(), Duration::ZERO),
    ])
    .await;
    let c = Client::builder(url).max_attempts(3).build().unwrap();
    let r = resource();
    assert_send(c.authorize(&r, "read"));
    assert!(
        tokio::time::timeout(Duration::from_millis(80), c.authorize(&r, "read"))
            .await
            .is_err()
    );
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(requests.lock().unwrap().len(), 1);
    task.abort();
}
#[test]
fn timestamp_expiry_and_redaction() {
    let ts = Timestamp::parse("2027-01-01T01:00:00.123456+01:00").unwrap();
    assert_eq!(ts.as_str(), "2027-01-01T00:00:00.123Z");
    for (expiry, expected) in [
        (None, None),
        (Some(ExpiryUpdate::Clear), Some(serde_json::Value::Null)),
        (
            Some(ExpiryUpdate::Set(ts.clone())),
            Some(serde_json::json!(ts)),
        ),
    ] {
        let v = serde_json::to_value(Command::ChangeRole {
            input: input(),
            subject: resource(),
            role: "viewer".into(),
            expires_at: expiry,
        })
        .unwrap();
        assert_eq!(v.get("expiresAt"), expected.as_ref());
    }
    let command = Command::AcceptInvitation {
        input: input(),
        token: "sensitive-token".into(),
    };
    assert!(!format!("{command:?}").contains("sensitive-token"));
    let error = Error::Http {
        status: 400,
        code: WireErrorCode::InvalidRequest,
        message: "sensitive-token".into(),
        issues: vec![],
    };
    assert!(!format!("{error:?} {error}").contains("sensitive-token"));
}
#[tokio::test]
async fn invalid_request_rejected_before_credentials() {
    let c = Client::builder("http://127.0.0.1:1")
        .header_provider(|| panic!("invalid input must not resolve credentials"))
        .build()
        .unwrap();
    let mut i = input();
    i.idempotency_key = String::new();
    assert!(matches!(
        c.revoke_member(i, resource()).await,
        Err(Error::Configuration(_))
    ));
}

#[tokio::test]
async fn structured_http_error_retains_fields_and_redacts_diagnostics() {
    let body = r#"{"error":{"code":"INVALID_REQUEST","message":"private detail","issues":[{"path":"private field","message":"private issue"}]}}"#;
    let (url, requests, task) = server(one(400, body)).await;
    let client = Client::builder(url).max_attempts(3).build().unwrap();
    let error = client.authorize(&resource(), "read").await.unwrap_err();
    assert!(!format!("{error} {error:?}").contains("private"));
    match error {
        Error::Http {
            status,
            code,
            message,
            issues,
        } => {
            assert_eq!(status, 400);
            assert_eq!(code, WireErrorCode::InvalidRequest);
            assert_eq!(message, "private detail");
            assert_eq!(issues.len(), 1);
            assert_eq!(issues[0].path, "private field");
            assert_eq!(issues[0].message, "private issue");
        }
        other => panic!("unexpected error {other:?}"),
    }
    task.await.unwrap();
    assert_eq!(requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn http_error_issues_are_empty_when_absent_and_refused_when_malformed() {
    for (issues, expected) in [
        ("", WireErrorCode::InvalidRequest),
        (r#","issues":null"#, WireErrorCode::UnexpectedResponse),
        (
            r#","issues":[{"path":"p"}]"#,
            WireErrorCode::UnexpectedResponse,
        ),
    ] {
        let body = format!(r#"{{"error":{{"code":"INVALID_REQUEST","message":"m"{issues}}}}}"#);
        let (url, _, task) = server(one(400, &body)).await;
        let client = Client::builder(url).build().unwrap();
        match client.authorize(&resource(), "read").await.unwrap_err() {
            Error::Http {
                status: 400,
                code,
                issues,
                ..
            } => {
                assert_eq!(code, expected);
                assert!(issues.is_empty());
            }
            other => panic!("unexpected error {other:?}"),
        }
        task.await.unwrap();
    }
}

#[test]
fn builder_rejects_invalid_configuration_and_invitation_debug_is_redacted() {
    for url in [
        "/relative",
        "ftp://example.test",
        "https://user:pass@example.test",
        "https://@example.test",
        "https://example.test?q=1",
        "https://example.test#frag",
        "https://example.test#",
        "https://example.test?",
        "https://example.test/v1/scopes/alpha/decisions:check#",
    ] {
        assert!(matches!(
            DecisionClient::builder(url).bearer_token("token").build(),
            Err(Error::Configuration(_))
        ));
        assert!(matches!(
            Client::builder(url).build(),
            Err(Error::Configuration(_))
        ));
    }
    for builder in [
        Client::builder("https://example.test").timeout(Duration::ZERO),
        Client::builder("https://example.test").max_attempts(0),
        Client::builder("https://example.test").max_attempts(6),
        Client::builder("https://example.test").max_response_bytes(0),
        Client::builder("https://example.test").max_response_bytes(64 * 1024 * 1024 + 1),
    ] {
        assert!(matches!(builder.build(), Err(Error::Configuration(_))));
    }
    let invitation = IssuedInvitation {
        id: "private-id".into(),
        token: "private-token".into(),
    };
    assert!(!format!("{invitation:?}").contains("private"));
    let result = IssueInvitationOutcome::Issued {
        sharing_revision: "1".into(),
        invitation,
    };
    assert!(!format!("{result:?}").contains("private"));
}

#[tokio::test]
async fn listing_unavailability_is_typed_and_malformed_envelopes_stay_closed() {
    let body = r#"{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"Access listing unavailable","reason":"changed"}}"#;
    let (url, _requests, task) = server(one(503, body)).await;
    let client = Client::builder(url).max_attempts(1).build().unwrap();
    match client.list_accessible("project", "read", 10, None).await {
        Err(Error::AccessListingUnavailable { status, reason, .. }) => {
            assert_eq!(status, 503);
            assert_eq!(reason, "changed");
        }
        other => panic!("expected AccessListingUnavailable, got {other:?}"),
    }
    task.abort();
    for body in [
        r#"{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"x"}}"#,
        r#"{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"x","reason":"later"}}"#,
        r#"{"error":{"code":"INTERNAL","message":"x","reason":"changed"}}"#,
    ] {
        let (url, _requests, task) = server(one(503, body)).await;
        let client = Client::builder(url).max_attempts(1).build().unwrap();
        assert!(matches!(
            client.list_accessible("project", "read", 10, None).await,
            Err(Error::Http {
                status: 503,
                code: WireErrorCode::UnexpectedResponse,
                ..
            })
        ));
        task.abort();
    }
}

const HIERARCHY_503: &str = r#"{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"Hierarchy unavailable","reason":"quarantined"}}"#;

async fn hierarchy_call(client: &Client, operation: &str) -> Result<(), Error> {
    match operation {
        "authorize" => client.authorize(&resource(), "read").await.map(|_| ()),
        "listAccessible" => client
            .list_accessible("project", "read", 10, None)
            .await
            .map(|_| ()),
        _ => client
            .grant_role(input(), ResourceRef::new("user", "bob"), "viewer", None)
            .await
            .map(|_| ()),
    }
}

#[tokio::test]
async fn hierarchy_unavailability_is_typed_on_every_operation() {
    for operation in ["authorize", "listAccessible", "grantRole"] {
        let (url, _requests, task) = server(one(503, HIERARCHY_503)).await;
        let client = Client::builder(url).max_attempts(1).build().unwrap();
        match hierarchy_call(&client, operation).await {
            Err(error @ Error::HierarchyUnavailable { .. }) => {
                assert!(!error.to_string().contains("Hierarchy unavailable"));
                assert!(!format!("{error:?}").contains("Hierarchy unavailable"));
                let Error::HierarchyUnavailable {
                    status,
                    reason,
                    message,
                } = error
                else {
                    unreachable!()
                };
                assert_eq!(status, 503);
                assert_eq!(reason, "quarantined");
                assert_eq!(message, "Hierarchy unavailable");
            }
            other => panic!("{operation}: expected HierarchyUnavailable, got {other:?}"),
        }
        task.abort();
    }
    assert_eq!(
        WireErrorCode::HierarchyUnavailable.as_str(),
        "HIERARCHY_UNAVAILABLE"
    );
}

#[tokio::test]
async fn hierarchy_unavailability_keeps_the_existing_retry() {
    let body =
        r#"{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"budget_exhausted"}}"#;
    let (url, requests, task) = server(vec![
        (503, body.into(), Duration::ZERO),
        (200, ALLOW.into(), Duration::ZERO),
    ])
    .await;
    let client = Client::builder(url).max_attempts(2).build().unwrap();
    assert!(
        client
            .authorize(&resource(), "read")
            .await
            .unwrap()
            .is_allowed()
    );
    task.await.unwrap();
    assert_eq!(requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn malformed_hierarchy_envelopes_stay_closed() {
    for (status, body) in [
        (
            503,
            r#"{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x"}}"#,
        ),
        (
            503,
            r#"{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"later"}}"#,
        ),
        (
            503,
            r#"{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"changed"}}"#,
        ),
        (
            503,
            r#"{"error":{"code":"INTERNAL","message":"x","reason":"quarantined"}}"#,
        ),
        (
            503,
            r#"{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"quarantined","issues":[]}}"#,
        ),
        (
            503,
            r#"{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"quarantined"},"extra":true}"#,
        ),
        (
            500,
            r#"{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"corrupt"}}"#,
        ),
        (
            400,
            r#"{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"corrupt"}}"#,
        ),
    ] {
        for operation in ["authorize", "grantRole"] {
            let (url, _requests, task) = server(one(status, body)).await;
            let client = Client::builder(url).max_attempts(1).build().unwrap();
            match hierarchy_call(&client, operation).await {
                Err(Error::Http {
                    status: got,
                    code: WireErrorCode::UnexpectedResponse,
                    ..
                }) => assert_eq!(got, status),
                other => panic!("{operation} {status} {body}: trusted {other:?}"),
            }
            task.abort();
        }
    }
}

#[tokio::test]
async fn hierarchy_domain_refusals_are_results_not_errors() {
    let schema: serde_json::Value =
        serde_json::from_str(include_str!("../src/schema.json")).unwrap();
    let canonical = schema["ExecuteResult"]["oneOf"][2]["properties"]["code"]["enum"]
        .as_array()
        .unwrap()
        .clone();
    for code in &canonical {
        let decoded: MutationFailureCode = serde_json::from_value(code.clone()).unwrap();
        assert_eq!(decoded.as_str(), code.as_str().unwrap());
    }
    for (code, expected) in [
        (
            "GOVERNANCE_REQUIRED",
            MutationFailureCode::GovernanceRequired,
        ),
        (
            "HIERARCHY_UNAVAILABLE",
            MutationFailureCode::HierarchyUnavailable,
        ),
        (
            "DELEGATION_UNAVAILABLE",
            MutationFailureCode::DelegationUnavailable,
        ),
        (
            "INHERITED_SCOPE_UNSUPPORTED",
            MutationFailureCode::InheritedScopeUnsupported,
        ),
        (
            "POLICY_GENERATION_CHANGED",
            MutationFailureCode::PolicyGenerationChanged,
        ),
        (
            "TENANT_ROLES_CHANGED",
            MutationFailureCode::TenantRolesChanged,
        ),
        ("POLICY_UNAVAILABLE", MutationFailureCode::PolicyUnavailable),
        (
            "SHARING_REVISION_CHANGED",
            MutationFailureCode::SharingRevisionChanged,
        ),
    ] {
        assert!(canonical.iter().any(|c| c == code));
        let body = format!(r#"{{"ok":false,"code":"{code}"}}"#);
        let (url, _requests, task) = server(one(200, &body)).await;
        let client = Client::builder(url).max_attempts(1).build().unwrap();
        let result = client
            .grant_role(input(), ResourceRef::new("user", "bob"), "viewer", None)
            .await
            .unwrap();
        assert!(!result.is_ok());
        assert_eq!(result.code(), code);
        assert!(matches!(result, MutationResult::Refused(ref got) if *got == expected));
        task.abort();
    }
    for body in [
        r#"{"ok":false,"code":"HIERARCHY_UNAVAILABLE","reason":"quarantined"}"#,
        r#"{"ok":false,"code":"SOMETHING_ELSE"}"#,
    ] {
        let (url, _requests, task) = server(one(200, body)).await;
        let client = Client::builder(url).max_attempts(1).build().unwrap();
        assert!(matches!(
            client
                .grant_role(input(), ResourceRef::new("user", "bob"), "viewer", None)
                .await,
            Err(Error::Protocol(_))
        ));
        task.abort();
    }
}

#[tokio::test]
async fn conditional_command_contract() {
    let command = || Command::RevokeMember {
        input: input(),
        subject: ResourceRef::new("user", "alice"),
    };
    for (revision, status, code, body) in [
        (
            "0",
            200,
            "APPLIED",
            r#"{"ok":true,"code":"APPLIED","sharingRevision":"13"}"#,
        ),
        (
            "12",
            200,
            "ALREADY_APPLIED",
            r#"{"ok":true,"code":"ALREADY_APPLIED","sharingRevision":"13"}"#,
        ),
        (
            "r1",
            200,
            "SHARING_REVISION_CHANGED",
            r#"{"ok":false,"code":"SHARING_REVISION_CHANGED"}"#,
        ),
        (
            "rev-abc_1",
            404,
            "UNKNOWN_OPERATION",
            r#"{"error":{"code":"UNKNOWN_OPERATION","message":"Unavailable"}}"#,
        ),
        (
            "0042",
            200,
            "unexpected invitation",
            r#"{"ok":true,"code":"APPLIED","sharingRevision":"13","invitation":{"id":"i","token":"secret"}}"#,
        ),
    ] {
        // Keep listening so an unconditional fallback would also be captured.
        let mut responses = one(status, body);
        responses.extend(one(
            200,
            r#"{"ok":true,"code":"APPLIED","sharingRevision":"14"}"#,
        ));
        let (url, requests, task) = server(responses).await;
        let client = Client::builder(url).max_attempts(3).build().unwrap();
        for revision in ["", &"1".repeat(129), &"😀".repeat(65)] {
            assert!(matches!(
                client.execute_if_unchanged(command(), revision).await,
                Err(Error::Configuration(_))
            ));
        }
        assert!(requests.lock().unwrap().is_empty());
        let result = client.execute_if_unchanged(command(), revision).await;
        match (code, result) {
            (
                "APPLIED",
                Ok(MutationResult::Applied {
                    sharing_revision,
                    invitation: None,
                }),
            )
            | ("ALREADY_APPLIED", Ok(MutationResult::AlreadyApplied { sharing_revision })) => {
                assert_eq!(sharing_revision, "13")
            }
            (
                "SHARING_REVISION_CHANGED",
                Ok(MutationResult::Refused(MutationFailureCode::SharingRevisionChanged)),
            )
            | (
                "UNKNOWN_OPERATION",
                Err(Error::Http {
                    status: 404,
                    code: WireErrorCode::UnknownOperation,
                    ..
                }),
            ) => (),
            ("unexpected invitation", Err(Error::Protocol(_))) => (),
            _ => panic!("unexpected outcome for {code}"),
        }
        task.abort();
        let captured = requests.lock().unwrap();
        assert_eq!(captured.len(), 1);
        let raw = std::str::from_utf8(&captured[0]).unwrap();
        assert!(raw.starts_with("POST /v1/sharing.executeIfUnchanged HTTP/1.1\r\n"));
        let body: serde_json::Value =
            serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(
            body,
            serde_json::json!({"command":command(),"expectedSharingRevision":revision})
        );
    }
}

#[tokio::test]
async fn audit_unavailability_is_typed() {
    let (url, _, task) = server(one(
        503,
        r#"{"error":{"code":"AUDIT_UNAVAILABLE","message":"Decision audit unavailable"}}"#,
    ))
    .await;
    let client = Client::builder(url).max_attempts(1).build().unwrap();
    assert!(matches!(
        client.authorize(&resource(), "read").await,
        Err(Error::AuditUnavailable { status: 503, .. })
    ));
    task.await.unwrap();
}

#[tokio::test]
async fn delegated_wire() {
    let cases: serde_json::Value = serde_json::from_str(include_str!(
        "../../../packages/http/tests/fixtures/delegated-wire.json"
    ))
    .unwrap();
    for (name, case) in cases.as_object().unwrap() {
        let mut examples: Vec<_> = case["responses"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (200, r.clone(), 0))
            .collect();
        let mut malformed = examples[0].1.clone();
        malformed["unexpected"] = true.into();
        examples.extend([(200,malformed,1),(404,serde_json::json!({"error":{"code":"UNKNOWN_OPERATION","message":"Unknown operation"}}),2),(404,serde_json::json!({"error":{"code":"UNKNOWN_OPERATION","message":"Unknown operation","extra":1}}),1)]);
        if name == "narrow" {
            examples.push((503, serde_json::json!({}), 3));
        }
        for (status, answer, expected) in examples {
            let (url, requests, task) = server(one(status, &answer.to_string())).await;
            let client = Client::builder(url).max_attempts(3).build().unwrap();
            let request = case["request"].clone();
            let result = match name.as_str() {
                "check" => client
                    .delegated_check(&serde_json::from_value(request).unwrap())
                    .await
                    .map(|r| serde_json::to_value(r).unwrap()),
                "issueRoot" => client
                    .delegated_issue_root(&serde_json::from_value(request).unwrap())
                    .await
                    .map(|r| serde_json::to_value(r).unwrap()),
                "issueChild" => client
                    .delegated_issue_child(&serde_json::from_value(request).unwrap())
                    .await
                    .map(|r| serde_json::to_value(r).unwrap()),
                "narrow" => client
                    .delegated_narrow(&serde_json::from_value(request).unwrap())
                    .await
                    .map(|r| serde_json::to_value(r).unwrap()),
                "revoke" => client
                    .delegated_revoke(&serde_json::from_value(request).unwrap())
                    .await
                    .map(|r| serde_json::to_value(r).unwrap()),
                "listGrants" => client
                    .delegated_list_grants(&serde_json::from_value(request).unwrap())
                    .await
                    .map(|r| serde_json::to_value(r).unwrap()),
                "resolveOutcome" => client
                    .delegated_resolve_outcome(&serde_json::from_value(request).unwrap())
                    .await
                    .map(|r| serde_json::to_value(r).unwrap()),
                _ => panic!("unknown fixture operation"),
            };
            match expected {
                3 => assert!(matches!(result, Err(Error::Http { status: 503, .. }))),
                0 => assert_eq!(result.unwrap(), answer),
                1 if status == 404 => assert!(matches!(
                    result,
                    Err(Error::Http {
                        code: WireErrorCode::UnexpectedResponse,
                        ..
                    })
                )),
                1 => assert!(matches!(result, Err(Error::Protocol(_)))),
                _ => assert!(matches!(
                    result,
                    Err(Error::Http {
                        status: 404,
                        code: WireErrorCode::UnknownOperation,
                        ..
                    })
                )),
            }
            task.await.unwrap();
            let reqs = requests.lock().unwrap();
            assert_eq!(reqs.len(), 1);
            let raw = String::from_utf8_lossy(&reqs[0]);
            assert!(raw.starts_with(&format!("POST /v1/sharing.delegated.{name} ")));
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(raw.split("\r\n\r\n").nth(1).unwrap())
                    .unwrap(),
                case["request"]
            );
        }
    }
}

/// Pads a response's repeated row until the body is over 1 MiB, within the default 4 MiB limit.
fn many(row: impl Fn(usize) -> String) -> (usize, String) {
    let count = (1024 * 1024) / row(0).len() + 1;
    (count, (0..count).map(row).collect::<Vec<_>>().join(","))
}

#[tokio::test]
async fn large_access_details_decode_completely() {
    let (count, members) = many(|i| {
        format!(
            r#"{{"subject":{{"type":"user","id":"user_{i}"}},"role":"editor","createdAt":"2025-01-01T00:00:00.000Z","createdBy":{{"type":"user","id":"owner"}}}}"#
        )
    });
    let body = format!(
        r#"{{"ok":true,"code":"DESCRIBED","access":{{"direct":{{"resource":{{"type":"project","id":"project_1"}},"sharingRevision":"7","owner":{{"subject":{{"type":"user","id":"owner"}},"createdAt":"2025-01-01T00:00:00.000Z","createdBy":{{"type":"user","id":"owner"}}}},"members":[{members}]}},"inherited":[]}}}}"#
    );
    // One malformed row at the very end refuses the whole response.
    let malformed = body.replacen(&format!(r#""id":"user_{}""#, count - 1), r#""id":7"#, 1);
    assert_ne!(malformed, body);
    let (url, _, task) = server(vec![
        (200, body, Duration::ZERO),
        (200, malformed, Duration::ZERO),
    ])
    .await;
    let client = Client::builder(url).build().unwrap();
    let AccessDetailsResult::Described(access) =
        client.describe_access_details(&resource()).await.unwrap()
    else {
        panic!("details denied")
    };
    assert_eq!(access.direct.sharing_revision, "7");
    assert_eq!(access.direct.members.len(), count);
    for (i, member) in access.direct.members.iter().enumerate() {
        assert_eq!(member.subject.id, format!("user_{i}"));
    }
    assert!(matches!(
        client.describe_access_details(&resource()).await,
        Err(Error::Protocol(_))
    ));
    task.await.unwrap();
}

#[tokio::test]
async fn large_audit_history_decodes_completely() {
    let (count, events) = many(|i| {
        format!(
            r#"{{"id":"event_{i}","tenantId":"t","resourceType":"project","resourceId":"project_1","actor":{{"type":"user","id":"owner"}},"action":"member.granted","occurredAt":"2025-01-01T00:00:00.000Z"}}"#
        )
    });
    let body = format!(
        r#"{{"ok":true,"code":"LISTED","page":{{"resource":{{"type":"project","id":"project_1"}},"events":[{events}],"nextCursor":"next","exhausted":false}}}}"#
    );
    let (url, _, task) = server(vec![
        (200, body, Duration::ZERO),
        (
            200,
            r#"{"ok":false,"code":"NOT_FOUND_OR_DENIED"}"#.into(),
            Duration::ZERO,
        ),
        (200, r#"{"ok":true,"code":"LISTED"}"#.into(), Duration::ZERO),
    ])
    .await;
    let client = Client::builder(url).build().unwrap();
    let AuditResult::Listed(page) = client.audit_history(&resource(), 100, None).await.unwrap()
    else {
        panic!("audit denied")
    };
    assert_eq!(page.resource, resource());
    assert_eq!(page.next_cursor.as_deref(), Some("next"));
    assert!(!page.exhausted);
    assert_eq!(page.events.len(), count);
    for (i, event) in page.events.iter().enumerate() {
        assert_eq!(event.id, format!("event_{i}"));
    }
    assert!(matches!(
        client.audit_history(&resource(), 100, None).await.unwrap(),
        AuditResult::Denied
    ));
    assert!(matches!(
        client.audit_history(&resource(), 100, None).await,
        Err(Error::Protocol(_))
    ));
    task.await.unwrap();
}

#[tokio::test]
async fn permissions_reject_inconsistent_evaluations() {
    use serde_json::json;
    let permissions = json!({
        "resource":resource(), "sharingRevision":"1",
        "allowed":{"read":true,"edit":false},
        "decisions":{"read":{"allowed":true},"edit":{"allowed":false}}
    });
    for changes in [
        json!({"resource":ResourceRef::new("folder", "project_1")}),
        json!({"resource":ResourceRef::new("project", "project_2")}),
        json!({"allowed":{"read":true,"write":false}}),
        json!({"allowed":{"read":true}}),
        json!({"allowed":{"read":true,"edit":true}}),
        json!({"allowed":{"read":false},"decisions":{"read":{"allowed":false}}}),
    ] {
        let mut data = permissions.clone();
        data.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        let body = json!({"ok":true,"code":"EVALUATED","permissions":data}).to_string();
        let (url, _, task) = server(one(200, &body)).await;
        let client = Client::builder(url).build().unwrap();
        assert!(
            matches!(
                client.permissions(&resource()).await,
                Err(Error::Protocol(_))
            ),
            "{body}"
        );
        task.await.unwrap();
    }
}

#[tokio::test]
async fn header_provider_overlays_static_headers_per_operation() {
    let (url, requests, task) = server(vec![(200, ALLOW.into(), Duration::ZERO); 2]).await;
    let mut headers = HeaderMap::new();
    headers.insert("authorization", HeaderValue::from_static("Bearer static"));
    headers.insert("x-mode", HeaderValue::from_static("static"));
    let calls = AtomicUsize::new(0);
    let client = Client::builder(url)
        .headers(headers)
        .header_provider(move || {
            let mut supplied = HeaderMap::new();
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                supplied.insert("x-mode", HeaderValue::from_static("override"));
            }
            Ok(supplied)
        })
        .build()
        .unwrap();
    for _ in 0..2 {
        client.authorize(&resource(), "read").await.unwrap();
    }
    task.await.unwrap();
    for (raw, mode) in requests.lock().unwrap().iter().zip(["override", "static"]) {
        let request = String::from_utf8_lossy(raw);
        assert!(request.contains("authorization: Bearer static\r\n"));
        assert_eq!(request.matches("x-mode: ").count(), 1);
        assert!(request.contains(&format!("x-mode: {mode}\r\n")));
    }
}

#[test]
fn leave_serializes_only_the_resource_and_key() {
    assert_eq!(
        serde_json::to_value(Command::Leave { input: input() }).unwrap(),
        serde_json::json!({"kind":"leave","resource":resource(),"idempotencyKey":"saved-intent"})
    );
}
