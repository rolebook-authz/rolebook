use rolebook::*;
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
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
            let message = format!(
                "HTTP/1.1 {status} status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(message.as_bytes()).await;
        }
    });
    (url, captured, task)
}

fn one(status: u16, body: &str) -> Vec<(u16, String, Duration)> {
    vec![(status, body.into(), Duration::ZERO)]
}

fn load_fixture() -> Option<Value> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/http/tests/fixtures/explain-wire.json");
    if !path.exists() {
        return None;
    }
    Some(serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap())
}

fn set_at_path(root: &mut Value, path: &[Value], value: Value) {
    let mut cur = root;
    for seg in &path[..path.len() - 1] {
        cur = match seg {
            Value::String(key) => cur.get_mut(key).unwrap(),
            Value::Number(idx) => cur.get_mut(idx.as_u64().unwrap() as usize).unwrap(),
            other => panic!("unexpected path segment {other:?}"),
        };
    }
    match path.last().unwrap() {
        Value::String(key) => {
            cur.as_object_mut().unwrap().insert(key.clone(), value);
        }
        Value::Number(idx) => {
            cur.as_array_mut().unwrap()[idx.as_u64().unwrap() as usize] = value;
        }
        other => panic!("unexpected path segment {other:?}"),
    }
}

fn nested_tree(fixture: &Value, levels: usize) -> Value {
    let deep = &fixture["deepCases"];
    let mut node = deep["leaf"].clone();
    for _ in 0..levels {
        let mut wrapper = deep["logicalWrapper"].clone();
        wrapper["children"] = Value::Array(vec![node]);
        node = wrapper;
    }
    node
}

fn explained_with_tree(fixture: &Value, levels: usize) -> Value {
    let deep = &fixture["deepCases"];
    let sample = deep["sample"].as_str().unwrap();
    let mut value = fixture["explained"][sample].clone();
    let path = deep["treePath"].as_array().unwrap();
    set_at_path(&mut value, path, nested_tree(fixture, levels));
    value
}

fn project() -> ResourceRef {
    ResourceRef::new("project", "project_1")
}

fn viewer() -> ResourceRef {
    ResourceRef::new("user", "viewer")
}

#[tokio::test]
async fn every_canonical_wire_case() {
    let Some(fixture) = load_fixture() else {
        return;
    };
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() > 40);

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let status = case["status"].as_u64().unwrap() as u16;
        let body = if let Some(raw) = case["rawBody"].as_str() {
            raw.to_owned()
        } else if let Some(body) = case.get("body") {
            serde_json::to_string(body).unwrap()
        } else {
            let key = case["explained"].as_str().unwrap();
            let mut value = fixture["explained"][key].clone();
            if let Some(patches) = case["patch"].as_array() {
                for change in patches {
                    set_at_path(
                        &mut value,
                        change["path"].as_array().unwrap(),
                        change["value"].clone(),
                    );
                }
            }
            serde_json::to_string(&value).unwrap()
        };

        let (url, _, task) = server(one(status, &body)).await;
        let client = Client::builder(url).build().unwrap();
        let outcome = client
            .explain(&project(), "read", Some(&viewer()), None)
            .await;
        task.await.unwrap();

        let expect = &case["expect"];
        match expect["kind"].as_str().unwrap() {
            "result" => {
                let got = outcome.unwrap_or_else(|e| panic!("{name}: expected result, got {e:?}"));
                let want = if let Some(key) = expect["explained"].as_str() {
                    fixture["explained"][key].clone()
                } else {
                    expect["result"].clone()
                };
                let got_json = serde_json::to_value(&got).unwrap();
                assert_eq!(got_json, want, "case {name}");
                assert_eq!(got.is_ok(), want["ok"].as_bool().unwrap(), "case {name}");
                assert_eq!(got.code(), want["code"].as_str().unwrap(), "case {name}");
            }
            "error" => {
                let err = outcome.expect_err(&format!("{name}: expected error"));
                let want_status = expect["status"].as_u64().unwrap() as u16;
                let want_code = expect["code"].as_str().unwrap();
                if want_status == 200 {
                    assert!(
                        matches!(err, Error::Protocol(_)),
                        "case {name}: expected Protocol, got {err:?}"
                    );
                } else {
                    match err {
                        Error::Http { status, code, .. } => {
                            assert_eq!(status, want_status, "case {name}");
                            assert_eq!(code.as_str(), want_code, "case {name}");
                        }
                        other => panic!("case {name}: expected Http error, got {other:?}"),
                    }
                }
            }
            other => panic!("unknown expect kind {other}"),
        }
    }
}

#[tokio::test]
async fn request_is_exactly_the_input() {
    let not_found = r#"{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied"}}"#;
    let (url, requests, task) = server(vec![
        (404, not_found.into(), Duration::ZERO),
        (404, not_found.into(), Duration::ZERO),
    ])
    .await;
    let client = Client::builder(url).build().unwrap();

    let res = client
        .explain(&project(), "read", Some(&viewer()), Some("metadata.title"))
        .await
        .unwrap();
    assert_eq!(
        res,
        ExplainResult::Refused(InspectionFailureCode::NotFoundOrDenied)
    );
    let res = client
        .explain(&project(), "read", None, None)
        .await
        .unwrap();
    assert_eq!(
        res,
        ExplainResult::Refused(InspectionFailureCode::NotFoundOrDenied)
    );
    task.await.unwrap();

    let captured = requests.lock().unwrap();
    assert_eq!(captured.len(), 2);

    let first = String::from_utf8_lossy(&captured[0]);
    let (head0, body0) = first.split_once("\r\n\r\n").unwrap();
    assert!(head0.starts_with("POST /v1/sharing.explain HTTP/1.1"));
    assert_eq!(
        serde_json::from_str::<Value>(body0).unwrap(),
        json!({
            "resource": {"type": "project", "id": "project_1"},
            "action": "read",
            "subject": {"type": "user", "id": "viewer"},
            "field": "metadata.title"
        })
    );

    let second = String::from_utf8_lossy(&captured[1]);
    let (_, body1) = second.split_once("\r\n\r\n").unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(body1).unwrap(),
        json!({
            "resource": {"type": "project", "id": "project_1"},
            "action": "read"
        })
    );
}

#[tokio::test]
async fn invalid_requests_fail_before_credentials_and_transport() {
    let client = Client::builder("http://127.0.0.1:1")
        .header_provider(|| panic!("invalid explain input must not resolve credentials"))
        .build()
        .unwrap();
    let long = "😀".repeat(65);
    let bad_resource_empty = ResourceRef::new("project", "");
    let bad_resource_long = ResourceRef::new("project", long.clone());
    let bad_subject_empty = ResourceRef::new("user", "");
    let bad_subject_long = ResourceRef::new("user", long);

    for outcome in [
        client
            .explain(&bad_resource_empty, "read", None, None)
            .await,
        client.explain(&bad_resource_long, "read", None, None).await,
        client
            .explain(&project(), "read", Some(&bad_subject_empty), None)
            .await,
        client
            .explain(&project(), "read", Some(&bad_subject_long), None)
            .await,
    ] {
        assert!(matches!(outcome, Err(Error::Configuration(_))));
    }
}

#[tokio::test]
async fn never_retried_even_when_retries_are_enabled() {
    let unavailable =
        r#"{"error":{"code":"INSPECTION_UNAVAILABLE","message":"Inspection unavailable"}}"#;
    let not_found = r#"{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied"}}"#;

    // 1. Fixed 503 returns Refused(InspectionUnavailable) after 1 attempt.
    let (url, requests, task) = server(vec![
        (503, unavailable.into(), Duration::ZERO),
        (404, not_found.into(), Duration::ZERO),
    ])
    .await;
    let client = Client::builder(url).max_attempts(5).build().unwrap();
    let res = client
        .explain(&project(), "read", None, None)
        .await
        .unwrap();
    assert_eq!(
        res,
        ExplainResult::Refused(InspectionFailureCode::InspectionUnavailable)
    );
    assert_eq!(requests.lock().unwrap().len(), 1);
    task.abort();

    // 2. Non-fixed 502 returns Http UnexpectedResponse after 1 attempt.
    let (url, requests, task) = server(vec![
        (502, "bad gateway".into(), Duration::ZERO),
        (404, not_found.into(), Duration::ZERO),
    ])
    .await;
    let client = Client::builder(url).max_attempts(5).build().unwrap();
    let err = client
        .explain(&project(), "read", None, None)
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        Error::Http {
            status: 502,
            code: WireErrorCode::UnexpectedResponse,
            ..
        }
    ));
    assert_eq!(requests.lock().unwrap().len(), 1);
    task.abort();

    // 3. Transport failure is not retried.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let client = Client::builder(dead_url)
        .max_attempts(5)
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap();
    let err = client
        .explain(&project(), "read", None, None)
        .await
        .unwrap_err();
    assert!(matches!(err, Error::Transport(_)));

    // 4. Other operations still retry as configured.
    let (url, requests, task) = server(vec![
        (503, "{}".into(), Duration::ZERO),
        (
            200,
            r#"{"allowed":true,"code":"ALLOWED"}"#.into(),
            Duration::ZERO,
        ),
    ])
    .await;
    let client = Client::builder(url).max_attempts(5).build().unwrap();
    assert!(
        client
            .authorize(&project(), "read")
            .await
            .unwrap()
            .is_allowed()
    );
    task.await.unwrap();
    assert_eq!(requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn deep_nesting_and_response_limits() {
    let Some(fixture) = load_fixture() else {
        return;
    };
    let deep = &fixture["deepCases"];
    let core_max = deep["coreMaximumLevels"].as_u64().unwrap() as usize;
    let hostile = deep["hostileLevels"].as_u64().unwrap() as usize;
    let parser_levels = deep["parserLevels"].as_u64().unwrap() as usize;

    // Core maximum condition depth (16 logical levels, JSON depth 40) is accepted.
    let max_valid = explained_with_tree(&fixture, core_max);
    let max_raw = serde_json::to_string(&max_valid).unwrap();
    let (url, _, task) = server(one(200, &max_raw)).await;
    let client = Client::builder(url).build().unwrap();
    let res = client
        .explain(&project(), "read", None, None)
        .await
        .unwrap();
    task.await.unwrap();
    assert_eq!(serde_json::to_value(&res).unwrap(), max_valid);

    // Hostile condition tree (200 logical levels) returns Error::Protocol.
    let hostile_raw = serde_json::to_string(&explained_with_tree(&fixture, hostile)).unwrap();
    let (url, _, task) = server(one(200, &hostile_raw)).await;
    let client = Client::builder(url).build().unwrap();
    assert!(matches!(
        client.explain(&project(), "read", None, None).await,
        Err(Error::Protocol(_))
    ));
    task.await.unwrap();

    // Deep error bodies keep their HTTP status with UnexpectedResponse.
    let deep_err =
        serde_json::to_string(&json!({"error": nested_tree(&fixture, hostile)})).unwrap();
    for status in [400u16, 404, 429, 500, 503] {
        let (url, _, task) = server(one(status, &deep_err)).await;
        let client = Client::builder(url).build().unwrap();
        assert!(matches!(
            client.explain(&project(), "read", None, None).await,
            Err(Error::Http {
                status: got,
                code: WireErrorCode::UnexpectedResponse,
                ..
            }) if got == status
        ));
        task.await.unwrap();
    }

    // 100,000 nested arrays do not overflow the stack.
    let deep_arrays = format!("{}{}", "[".repeat(parser_levels), "]".repeat(parser_levels));
    let (url, _, task) = server(one(200, &deep_arrays)).await;
    let client = Client::builder(url).build().unwrap();
    assert!(matches!(
        client.explain(&project(), "read", None, None).await,
        Err(Error::Protocol(_))
    ));
    task.await.unwrap();

    let (url, _, task) = server(one(404, &deep_arrays)).await;
    let client = Client::builder(url).build().unwrap();
    assert!(matches!(
        client.explain(&project(), "read", None, None).await,
        Err(Error::Http {
            status: 404,
            code: WireErrorCode::UnexpectedResponse,
            ..
        })
    ));
    task.await.unwrap();

    // Response size limit on 404 returns Error::Protocol.
    let not_found = fixture["fixedBodies"]["NOT_FOUND_OR_DENIED"]["text"]
        .as_str()
        .unwrap();
    let (url, _, task) = server(one(404, not_found)).await;
    let client = Client::builder(url).max_response_bytes(16).build().unwrap();
    assert!(matches!(
        client.explain(&project(), "read", None, None).await,
        Err(Error::Protocol(_))
    ));
    task.abort();
}

#[test]
fn explain_future_is_send_and_condition_result_serializes() {
    fn assert_send<T: Send>(_: T) {}
    let client = Client::builder("https://example.test/api").build().unwrap();
    let r = project();
    let v = viewer();
    assert_send(client.explain(&r, "read", Some(&v), Some("metadata.title")));

    for (val, expected) in [
        (InspectionConditionResult::True, json!(true)),
        (InspectionConditionResult::False, json!(false)),
        (InspectionConditionResult::Unknown, json!("unknown")),
    ] {
        let encoded = serde_json::to_value(val).unwrap();
        assert_eq!(encoded, expected);
        let decoded: InspectionConditionResult = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded, val);
    }
    for bad in [json!("true"), json!("maybe"), json!(1), json!(null)] {
        assert!(serde_json::from_value::<InspectionConditionResult>(bad).is_err());
    }
}

#[tokio::test]
async fn large_explanation_decodes_completely_and_refusal_stays_a_result() {
    let Some(fixture) = load_fixture() else {
        return;
    };
    let mut large = fixture["explained"]["denied"].clone();
    let trace = large["explanation"]["decision"]["trace"]
        .as_array_mut()
        .unwrap();
    let rows = trace.clone();
    let row_bytes = serde_json::to_string(&rows).unwrap().len();
    // Over 1 MiB, within the default 4 MiB limit.
    for _ in 0..(1024 * 1024) / row_bytes + 1 {
        trace.extend(rows.iter().cloned());
    }
    let body = serde_json::to_string(&large).unwrap();
    assert!(body.len() > 1024 * 1024);
    // One malformed row at the very end refuses the whole response.
    let mut malformed = large.clone();
    *malformed["explanation"]["decision"]["trace"]
        .as_array_mut()
        .unwrap()
        .last_mut()
        .unwrap() = json!({"outcome": 7});
    let refusal = fixture["fixedBodies"]["NOT_FOUND_OR_DENIED"]["text"]
        .as_str()
        .unwrap();
    let (url, _, task) = server(vec![
        (200, body, Duration::ZERO),
        (200, malformed.to_string(), Duration::ZERO),
        (404, refusal.into(), Duration::ZERO),
    ])
    .await;
    let client = Client::builder(url).build().unwrap();
    let explained = client
        .explain(&project(), "read", None, None)
        .await
        .unwrap();
    assert!(explained.is_ok());
    assert!(serde_json::to_value(&explained).unwrap() == large);
    assert!(matches!(
        client.explain(&project(), "read", None, None).await,
        Err(Error::Protocol(_))
    ));
    assert!(matches!(
        client.explain(&project(), "read", None, None).await,
        Ok(ExplainResult::Refused(
            InspectionFailureCode::NotFoundOrDenied
        ))
    ));
    task.await.unwrap();
}
