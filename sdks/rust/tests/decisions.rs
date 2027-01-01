use rolebook::*;
use serde_json::Value;
use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};

const CORPUS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../conformance/decision-service-v1.json"
);

fn corpus() -> Value {
    let raw = std::fs::read_to_string(CORPUS).expect("conformance corpus is readable");
    serde_json::from_str(&raw).expect("conformance corpus is JSON")
}

/// One captured HTTP/1.1 request.
#[derive(Debug)]
struct Captured {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Captured {
    fn header(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
            .collect()
    }
}

async fn read_request(stream: &mut TcpStream) -> Captured {
    let mut raw = Vec::new();
    let mut buf = [0; 4096];
    let end = loop {
        let n = stream.read(&mut buf).await.unwrap();
        assert!(n > 0, "connection closed before the request headers");
        raw.extend_from_slice(&buf[..n]);
        if let Some(end) = raw.windows(4).position(|s| s == b"\r\n\r\n") {
            break end;
        }
    };
    let head = String::from_utf8(raw[..end].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next().unwrap().split(' ');
    let method = request_line.next().unwrap().to_owned();
    let path = request_line.next().unwrap().to_owned();
    let headers: Vec<(String, String)> = lines
        .map(|line| {
            let (name, value) = line.split_once(':').unwrap();
            (name.trim().to_ascii_lowercase(), value.trim().to_owned())
        })
        .collect();
    let length: usize = headers
        .iter()
        .find(|(n, _)| n == "content-length")
        .map_or(0, |(_, v)| v.parse().unwrap());
    while raw.len() < end + 4 + length {
        let n = stream.read(&mut buf).await.unwrap();
        assert!(n > 0, "connection closed before the request body");
        raw.extend_from_slice(&buf[..n]);
    }
    Captured {
        method,
        path,
        headers,
        body: raw[end + 4..end + 4 + length].to_vec(),
    }
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    delay: Duration,
    chunked: bool,
}

impl Reply {
    fn from_vector(response: &Value) -> Self {
        Reply {
            status: response["status"].as_u64().unwrap() as u16,
            headers: response["headers"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
                .collect(),
            body: response["body"].as_str().unwrap().as_bytes().to_vec(),
            delay: Duration::from_millis(response["delayMs"].as_u64().unwrap_or(0)),
            chunked: false,
        }
    }
    fn bytes(&self) -> Vec<u8> {
        let mut out = format!("HTTP/1.1 {} Stub\r\n", self.status);
        for (name, value) in &self.headers {
            out.push_str(&format!("{name}: {value}\r\n"));
        }
        if self.chunked {
            out.push_str("Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
            let mut bytes = out.into_bytes();
            for chunk in self.body.chunks(16) {
                bytes.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
                bytes.extend_from_slice(chunk);
                bytes.extend_from_slice(b"\r\n");
            }
            bytes.extend_from_slice(b"0\r\n\r\n");
            return bytes;
        }
        out.push_str(&format!(
            "Content-Length: {}\r\nConnection: close\r\n\r\n",
            self.body.len()
        ));
        let mut bytes = out.into_bytes();
        bytes.extend_from_slice(&self.body);
        bytes
    }
}

/// Serves each reply on its own connection and returns the captured requests.
async fn stub(replies: Vec<Reply>) -> (String, JoinHandle<Vec<Captured>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let mut captured = Vec::new();
        for reply in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            captured.push(read_request(&mut stream).await);
            tokio::time::sleep(reply.delay).await;
            let _ = stream.write_all(&reply.bytes()).await;
            let _ = stream.shutdown().await;
        }
        captured
    });
    (url, task)
}

fn client(url: &str, token: &str, timeout_ms: u64) -> DecisionClient {
    DecisionClient::builder(url)
        .bearer_token(token)
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .unwrap()
}

fn check_input(value: &Value) -> CheckRequest {
    serde_json::from_value(value.clone()).unwrap()
}

fn batch_input(value: &Value) -> Vec<BatchCheck> {
    serde_json::from_value(value.clone()).unwrap()
}

fn assert_outcome(name: &str, outcome: &DecisionOutcome, expected: &Value, request_id: &str) {
    let kind = expected["outcome"].as_str().unwrap();
    match (kind, outcome) {
        ("allowed", DecisionOutcome::Allowed(d)) | ("denied", DecisionOutcome::Denied(d)) => {
            assert_eq!(d.code.as_str(), expected["code"], "{name}: code");
            assert_eq!(d.request_id, request_id, "{name}: request id");
            if let Some(ms) = expected.get("observedAtMs") {
                assert_eq!(d.observed_at_ms, ms.as_u64().unwrap(), "{name}");
            }
            if let Some(ms) = expected.get("evaluatedAtMs") {
                assert_eq!(d.evaluated_at_ms, ms.as_u64().unwrap(), "{name}");
            }
            assert_eq!(d.policy.digest.len(), 64, "{name}");
        }
        ("no_decision", DecisionOutcome::NoDecision(no)) => {
            assert_eq!(no.error.as_str(), expected["error"], "{name}: error");
            if let Some(status) = expected.get("status") {
                assert_eq!(no.status, Some(status.as_u64().unwrap() as u16), "{name}");
            }
        }
        ("unavailable", DecisionOutcome::Unavailable(_)) => {}
        _ => panic!("{name}: expected {kind}, got {outcome:?}"),
    }
}

fn assert_enforce(name: &str, verdict: Result<(), Refused>, expected: &Value) {
    match expected.as_str().unwrap() {
        "permit" => assert_eq!(verdict, Ok(()), "{name}: enforce"),
        "refuse" => assert!(verdict.is_err(), "{name}: enforce must refuse"),
        other => panic!("{name}: unknown enforce verdict {other}"),
    }
}

#[tokio::test]
async fn conformance_vectors() {
    let corpus = corpus();
    assert_eq!(corpus["version"], 1);
    assert_eq!(corpus["mediaType"], DECISION_MEDIA_TYPE);
    let token = corpus["client"]["token"].as_str().unwrap();
    let timeout_ms = corpus["client"]["timeoutMs"].as_u64().unwrap();
    let vectors = corpus["vectors"].as_array().unwrap();
    assert!(!vectors.is_empty());
    for vector in vectors {
        let name = vector["name"].as_str().unwrap();
        let scope = vector["scopeId"].as_str().unwrap();
        let (url, server) = stub(vec![Reply::from_vector(&vector["response"])]).await;
        let client = client(&url, token, timeout_ms);
        let expected = &vector["expected"];
        match vector["operation"].as_str().unwrap() {
            "check" => {
                let check = check_input(&vector["input"]["check"]);
                let outcome = client.check(scope, &check).await.unwrap();
                let request_id = expected["requestId"].as_str().unwrap_or("");
                assert_outcome(name, &outcome, expected, request_id);
                if let DecisionOutcome::NoDecision(no) = &outcome {
                    assert_eq!(
                        no.request_id.as_deref(),
                        expected["requestId"].as_str(),
                        "{name}: request id"
                    );
                }
                assert_enforce(name, outcome.enforce(), &vector["enforce"]);
            }
            "checkBatch" => {
                let items = batch_input(&vector["input"]["checks"]);
                let outcome = client.check_batch(scope, &items).await.unwrap();
                match (expected["outcome"].as_str().unwrap(), &outcome) {
                    (
                        "batch",
                        BatchOutcome::Completed {
                            request_id,
                            items: results,
                        },
                    ) => {
                        assert_eq!(request_id, expected["requestId"].as_str().unwrap());
                        let want = expected["results"].as_array().unwrap();
                        assert_eq!(results.len(), want.len(), "{name}");
                        for (got, want) in results.iter().zip(want) {
                            assert_eq!(got.id, want["id"].as_str().unwrap(), "{name}");
                            assert_outcome(name, &got.outcome, want, request_id);
                        }
                    }
                    ("no_decision", BatchOutcome::NoDecision(no)) => {
                        assert_eq!(no.error.as_str(), expected["error"], "{name}");
                        assert_eq!(no.status, expected["status"].as_u64().map(|s| s as u16));
                        assert_eq!(no.request_id.as_deref(), expected["requestId"].as_str());
                    }
                    ("unavailable", BatchOutcome::Unavailable(_)) => {}
                    (kind, other) => panic!("{name}: expected {kind}, got {other:?}"),
                }
                let verdicts = vector["enforce"].as_object().unwrap();
                let mut all_permit = true;
                for item in &items {
                    let verdict = &verdicts[&item.id];
                    all_permit &= verdict == "permit";
                    assert_enforce(name, outcome.enforce_item(&item.id), verdict);
                }
                assert_eq!(outcome.enforce_all().is_ok(), all_permit, "{name}");
                assert!(outcome.enforce_item("absent").is_err(), "{name}");
            }
            other => panic!("{name}: unknown operation {other}"),
        }
        let delayed = vector["response"].get("delayMs").is_some();
        let captured = if delayed {
            // The client gave up; the stub is still sleeping. The request was read first.
            server.abort();
            None
        } else {
            Some(server.await.unwrap())
        };
        let Some(captured) = captured else {
            continue;
        };
        assert_eq!(captured.len(), 1, "{name}: exactly one attempt");
        let request = &captured[0];
        let want = &vector["expectedRequest"];
        assert_eq!(request.method, want["method"].as_str().unwrap(), "{name}");
        assert_eq!(request.path, want["path"].as_str().unwrap(), "{name}");
        assert_eq!(
            request.header("authorization"),
            vec![format!("Bearer {token}").as_str()],
            "{name}"
        );
        assert_eq!(
            request.header("content-type"),
            vec![DECISION_MEDIA_TYPE],
            "{name}"
        );
        assert_eq!(
            request.header("accept"),
            vec![DECISION_MEDIA_TYPE],
            "{name}"
        );
        assert_eq!(request.header("accept-encoding"), ["identity"], "{name}");
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(body, want["body"], "{name}: request body");
    }
}

#[tokio::test]
async fn delayed_vectors_still_send_the_expected_request() {
    let corpus = corpus();
    let token = corpus["client"]["token"].as_str().unwrap();
    let timeout_ms = corpus["client"]["timeoutMs"].as_u64().unwrap();
    for vector in corpus["vectors"].as_array().unwrap() {
        if vector["response"].get("delayMs").is_none() {
            continue;
        }
        let name = vector["name"].as_str().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let capture = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_request(&mut stream).await;
            (request, stream)
        });
        let client = client(&url, token, timeout_ms);
        let started = std::time::Instant::now();
        let scope = vector["scopeId"].as_str().unwrap();
        let unavailable = match vector["operation"].as_str().unwrap() {
            "check" => matches!(
                client
                    .check(scope, &check_input(&vector["input"]["check"]))
                    .await
                    .unwrap(),
                DecisionOutcome::Unavailable(UnavailableCause::Timeout)
            ),
            _ => matches!(
                client
                    .check_batch(scope, &batch_input(&vector["input"]["checks"]))
                    .await
                    .unwrap(),
                BatchOutcome::Unavailable(UnavailableCause::Timeout)
            ),
        };
        assert!(unavailable, "{name}: timeout is Unavailable(Timeout)");
        assert!(started.elapsed() < Duration::from_millis(1000), "{name}");
        let (request, _stream) = capture.await.unwrap();
        assert_eq!(request.header("accept-encoding"), ["identity"], "{name}");
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(body, vector["expectedRequest"]["body"], "{name}");
        assert_eq!(request.path, vector["expectedRequest"]["path"], "{name}");
    }
}

#[tokio::test]
async fn invalid_inputs_are_refused_locally() {
    let corpus = corpus();
    let token = corpus["client"]["token"].as_str().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let client = client(&url, token, 250);
    let invalid = corpus["invalidInputs"].as_array().unwrap();
    assert!(!invalid.is_empty());
    for vector in invalid {
        let name = vector["name"].as_str().unwrap();
        let scope = vector["scopeId"].as_str().unwrap();
        let refused = match vector["operation"].as_str().unwrap() {
            "check" => client
                .check(scope, &check_input(&vector["input"]["check"]))
                .await
                .is_err(),
            _ => client
                .check_batch(scope, &batch_input(&vector["input"]["checks"]))
                .await
                .is_err(),
        };
        assert!(refused, "{name}: must be refused locally");
    }
    // Further local refusals beyond the corpus.
    let good = CheckRequest::new(
        ResourceRef::new("user", "alice"),
        ResourceRef::new("project", "p1"),
        "read",
    );
    for check in [
        CheckRequest {
            action: String::new(),
            ..good.clone()
        },
        CheckRequest::new(
            ResourceRef::new("", "alice"),
            ResourceRef::new("project", "p1"),
            "read",
        ),
        CheckRequest::new(
            ResourceRef::new("user", "alice"),
            ResourceRef::new("project", ""),
            "read",
        ),
        CheckRequest::new(
            ResourceRef::new("user", "x".repeat(129)),
            ResourceRef::new("project", "p1"),
            "read",
        ),
        good.clone().with_field(""),
    ] {
        assert!(client.check("acme", &check).await.is_err(), "{check:?}");
    }
    for scope in ["", "-acme", "_acme", "ac me", "acmé"] {
        assert!(client.check(scope, &good).await.is_err(), "{scope}");
    }
    assert!(
        client
            .check_batch("acme", &[BatchCheck::new("x".repeat(65), good.clone())])
            .await
            .is_err()
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), listener.accept())
            .await
            .is_err(),
        "no connection is made for invalid input"
    );
}

fn allow_body() -> String {
    r#"{"kind":"decision","allowed":true,"code":"ALLOWED","policy":{"modelId":"m","policyGeneration":"g","digest":"9f2c000000000000000000000000000000000000000000000000000000001a2b"},"consistency":{"kind":"captured_inputs","observedAtMs":1,"evaluatedAtMs":2},"requestId":"a5000000000000000000000000000001"}"#.into()
}

fn ok_reply(status: u16, body: String) -> Reply {
    Reply {
        status,
        headers: vec![
            ("content-type".into(), DECISION_MEDIA_TYPE.into()),
            ("cache-control".into(), "no-store".into()),
            (
                "x-request-id".into(),
                "a5000000000000000000000000000001".into(),
            ),
        ],
        body: body.into_bytes(),
        delay: Duration::ZERO,
        chunked: false,
    }
}

fn simple_check() -> CheckRequest {
    CheckRequest::new(
        ResourceRef::new("user", "alice"),
        ResourceRef::new("project", "p1"),
        "read",
    )
}

#[tokio::test]
async fn baseline_allow_is_allowed() {
    let (url, server) = stub(vec![ok_reply(200, allow_body())]).await;
    let outcome = client(&url, "t", 1000)
        .check("acme", &simple_check())
        .await
        .unwrap();
    assert!(outcome.is_allowed(), "{outcome:?}");
    server.await.unwrap();
}

#[tokio::test]
async fn redirects_are_never_followed() {
    let counter = Arc::new(AtomicUsize::new(0));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = counter.clone();
    let location = format!("{url}/followed");
    tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            seen.fetch_add(1, Ordering::SeqCst);
            read_request(&mut stream).await;
            let reply = if seen.load(Ordering::SeqCst) == 1 {
                let mut r = ok_reply(307, String::new());
                r.headers.push(("location".into(), location.clone()));
                r
            } else {
                ok_reply(200, allow_body())
            };
            let _ = stream.write_all(&reply.bytes()).await;
        }
    });
    // The default client refuses the redirect without following it.
    let outcome = client(&url, "t", 1000)
        .check("acme", &simple_check())
        .await
        .unwrap();
    assert!(
        matches!(
            outcome,
            DecisionOutcome::Unavailable(UnavailableCause::Redirect)
        ),
        "{outcome:?}"
    );
    assert_eq!(outcome.enforce(), Err(Refused::Unavailable));
    assert_eq!(counter.load(Ordering::SeqCst), 1);

    // An injected client that follows redirects reaches an allow from another URL: still refused.
    counter.store(0, Ordering::SeqCst);
    let following = reqwest::Client::builder().build().unwrap();
    let outcome = DecisionClient::builder(&url)
        .bearer_token("t")
        .http_client(following)
        .build()
        .unwrap()
        .check("acme", &simple_check())
        .await
        .unwrap();
    assert!(
        matches!(
            outcome,
            DecisionOutcome::Unavailable(UnavailableCause::Redirect)
        ),
        "{outcome:?}"
    );
}

#[tokio::test]
async fn oversize_responses_are_unavailable() {
    // Declared length above the limit.
    let (url, _server) = stub(vec![ok_reply(200, allow_body())]).await;
    let small = DecisionClient::builder(&url)
        .bearer_token("t")
        .max_response_bytes(64)
        .build()
        .unwrap();
    let outcome = small.check("acme", &simple_check()).await.unwrap();
    assert!(
        matches!(
            outcome,
            DecisionOutcome::Unavailable(UnavailableCause::ResponseTooLarge)
        ),
        "{outcome:?}"
    );
    // No declared length: the limit is enforced while streaming.
    let mut chunked = ok_reply(200, allow_body());
    chunked.chunked = true;
    let (url, _server) = stub(vec![chunked]).await;
    let small = DecisionClient::builder(&url)
        .bearer_token("t")
        .max_response_bytes(64)
        .build()
        .unwrap();
    let outcome = small.check("acme", &simple_check()).await.unwrap();
    assert!(
        matches!(
            outcome,
            DecisionOutcome::Unavailable(UnavailableCause::ResponseTooLarge)
        ),
        "{outcome:?}"
    );
    // The same chunked allow fits the default limit.
    let mut chunked = ok_reply(200, allow_body());
    chunked.chunked = true;
    let (url, _server) = stub(vec![chunked]).await;
    let outcome = client(&url, "t", 1000)
        .check("acme", &simple_check())
        .await
        .unwrap();
    assert!(outcome.is_allowed(), "{outcome:?}");
}

#[tokio::test]
async fn duplicate_members_and_headers_are_unavailable() {
    let duplicate = allow_body().replacen(
        r#""allowed":true,"#,
        r#""allowed":false,"allowed":true,"#,
        1,
    );
    let mut repeated = ok_reply(200, allow_body());
    repeated
        .headers
        .push(("cache-control".into(), "no-store".into()));
    let (url, server) = stub(vec![ok_reply(200, duplicate), repeated]).await;
    let client = client(&url, "t", 1000);
    for _ in 0..2 {
        let outcome = client.check("acme", &simple_check()).await.unwrap();
        assert!(
            matches!(
                outcome,
                DecisionOutcome::Unavailable(UnavailableCause::Protocol(_))
            ),
            "{outcome:?}"
        );
    }
    server.await.unwrap();
}

fn gzip_allow_reply() -> Reply {
    // gzip.compress(allow_body().encode(), mtime=0), so transparent decoding would allow.
    let mut reply = ok_reply(200, String::new());
    reply
        .headers
        .push(("content-encoding".into(), "gzip".into()));
    reply.body = b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x02\xff\x9d\x8e\xbd\x0e\xc2\x30\x0c\x84\
        \xdf\xc5\x73\x07\x5a\x89\x81\x6c\x95\x40\x08\xa9\x88\x91\x11\xa5\x89\xa9\
        \x22\xd2\x24\x24\x4e\x11\xaa\xfa\xee\xb8\xfc\x8d\x0c\x78\xf3\x9d\x7d\xf7\
        \x8d\x70\x31\x4e\x83\x00\x8d\xca\x24\xe3\x1d\x14\x20\xad\xf5\x37\x64\x91\
        \x62\xc6\x02\x94\xd7\xc8\x07\x75\xd3\x1c\x8e\x9b\x35\xfb\xc1\x5b\xa3\xee\
        \x20\x46\xe8\xd9\xb2\xbb\xf9\xbd\xff\xea\x5b\x74\x18\x25\xcd\x51\x02\x3a\
        \x96\xb5\xe9\x30\x11\x2f\xab\x73\xa5\x16\x7f\x4e\x29\xab\x16\xa6\x19\xc6\
        \x25\x93\x08\xdd\x0b\xe0\x0d\xaf\x64\xa0\x1c\x51\x9f\x8c\x0b\x99\x12\x97\
        \xfa\x36\x61\x1c\x50\xd7\xb4\x4f\x20\xca\x02\x70\x90\x36\x4b\xfa\x28\x15\
        \x67\x45\xbc\x66\x26\x7b\xf2\xcb\xe5\xef\x7a\x98\x1e\x60\x40\xee\x3f\x2a\
        \x01\x00\x00"
        .to_vec();
    reply
}

#[tokio::test]
async fn gzip_encoded_allow_is_never_a_decision() {
    let (url, server) = stub(vec![gzip_allow_reply(), gzip_allow_reply()]).await;
    // Prove the same reqwest build can transparently decode this exact fixture.
    let decoded = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .get(&url)
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(decoded.as_ref(), allow_body().as_bytes());
    let outcome = client(&url, "t", 1000)
        .check("acme", &simple_check())
        .await
        .unwrap();
    assert!(matches!(
        outcome,
        DecisionOutcome::Unavailable(UnavailableCause::Protocol("unsupported content encoding"))
    ));
    server.await.unwrap();
}

#[tokio::test]
async fn content_encoding_must_be_absent_or_a_single_identity() {
    let with_encodings = |values: &[&str]| {
        let mut reply = ok_reply(200, allow_body());
        for value in values {
            reply
                .headers
                .push(("content-encoding".into(), (*value).into()));
        }
        reply
    };
    let cases: [(&[&str], bool); 6] = [
        (&[], true),
        (&["identity"], true),
        (&["IDENTITY"], true),
        (&["gzip"], false),
        (&["br"], false),
        (&["identity", "identity"], false),
    ];
    let (url, server) = stub(cases.iter().map(|(v, _)| with_encodings(v)).collect()).await;
    let client = client(&url, "t", 1000);
    for (values, allowed) in cases {
        let outcome = client.check("acme", &simple_check()).await.unwrap();
        if allowed {
            assert!(outcome.is_allowed(), "{values:?}: {outcome:?}");
        } else {
            assert!(
                matches!(
                    outcome,
                    DecisionOutcome::Unavailable(UnavailableCause::Protocol(_))
                ),
                "{values:?}: {outcome:?}"
            );
            assert_eq!(outcome.enforce(), Err(Refused::Unavailable), "{values:?}");
        }
    }
    server.await.unwrap();
}

#[test]
fn enforce_all_refuses_an_empty_batch() {
    let empty = BatchOutcome::Completed {
        request_id: "a5000000000000000000000000000001".into(),
        items: Vec::new(),
    };
    assert_eq!(empty.enforce_all(), Err(Refused::EmptyBatch));
    assert_eq!(empty.enforce_item("absent"), Err(Refused::UnknownItem));
    assert_eq!(Refused::EmptyBatch.to_string(), "rolebook: empty batch");
}

#[tokio::test]
async fn connection_failure_is_unavailable() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let outcome = client(&url, "t", 1000)
        .check("acme", &simple_check())
        .await
        .unwrap();
    assert!(
        matches!(outcome, DecisionOutcome::Unavailable(_)),
        "{outcome:?}"
    );
    assert_eq!(outcome.enforce(), Err(Refused::Unavailable));
}

#[test]
fn configuration_is_validated_and_debug_redacts_the_token() {
    let secret = "s3cret-token";
    let builder = DecisionClient::builder("https://decisions.example.com").bearer_token(secret);
    assert!(!format!("{builder:?}").contains(secret));
    let client = builder.build().unwrap();
    assert!(!format!("{client:?}").contains(secret));
    assert!(
        DecisionClient::builder("https://decisions.example.com")
            .build()
            .is_err()
    );
    for token in ["", "a b", "a\nb", "=", "a=b"] {
        assert!(
            DecisionClient::builder("https://decisions.example.com")
                .bearer_token(token)
                .build()
                .is_err(),
            "{token:?}"
        );
    }
    for base in [
        "ftp://decisions.example.com",
        "https://user:pass@decisions.example.com",
        "https://decisions.example.com/?q",
        "not a url",
    ] {
        assert!(
            DecisionClient::builder(base)
                .bearer_token("t")
                .build()
                .is_err(),
            "{base}"
        );
    }
    assert!(
        DecisionClient::builder("https://decisions.example.com")
            .bearer_token("t")
            .timeout(Duration::ZERO)
            .build()
            .is_err()
    );
    let long = "a".repeat(8192);
    assert!(
        DecisionClient::builder("https://decisions.example.com")
            .bearer_token(long)
            .build()
            .is_err()
    );
}

#[test]
fn field_is_omitted_when_absent() {
    let value = serde_json::to_value(simple_check()).unwrap();
    assert!(value.get("field").is_none());
    let value = serde_json::to_value(simple_check().with_field("title")).unwrap();
    assert_eq!(value["field"], "title");
}
