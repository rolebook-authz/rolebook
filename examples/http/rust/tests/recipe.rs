use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    middleware,
    routing::get,
};
use rolebook_axum_example::{AppState, fixture_session, require_read};
use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use tower::ServiceExt;

fn guarded(state: AppState, called: Arc<AtomicUsize>) -> Router {
    Router::new()
        .route(
            "/projects/{id}",
            get(move || {
                let called = called.clone();
                async move {
                    called.fetch_add(1, Ordering::SeqCst);
                    "protected"
                }
            }),
        )
        .route_layer(middleware::from_fn_with_state(state, require_read))
}
fn request(auth: &str, id: &str) -> Request<Body> {
    Request::builder()
        .uri(format!("/projects/{id}"))
        .header("authorization", auth)
        .header("x-actor-id", "owner")
        .header("x-tenant-id", "tenant_b")
        .body(Body::empty())
        .unwrap()
}
#[tokio::test]
async fn real_sharing_identity_isolation_and_failure_mapping() {
    let base = std::env::var("ROLEBOOK_TEST_URL")
        .expect("run through sdks/tests/run.py --language rust --recipes");
    for (auth, id, scenario, expected) in [
        ("Bearer host-owner", "project_1", "axum-recipe", 200),
        ("Bearer host-viewer", "project_1", "axum-recipe", 200),
        ("Bearer host-viewer", "project_2", "axum-recipe", 403),
        ("Bearer host-owner", "missing", "axum-recipe", 403),
        ("", "project_1", "axum-recipe", 401),
        ("Bearer forged", "project_1", "axum-recipe", 401),
        ("Bearer broken", "project_1", "axum-recipe", 503),
        (
            "Bearer host-owner",
            "project_1",
            "axum-recipe-unavailable",
            503,
        ),
        (
            "Bearer host-owner",
            "project_1",
            "axum-recipe-malformed",
            503,
        ),
        (
            "Bearer host-owner",
            "project_1",
            "axum-recipe-redirect",
            503,
        ),
    ] {
        let state = AppState::new(format!("{base}/{scenario}"), |headers| async move {
            if headers
                .get("authorization")
                .is_some_and(|v| v == "Bearer broken")
            {
                Some("invalid".into())
            } else {
                fixture_session(headers).await
            }
        })
        .unwrap();
        let called = Arc::new(AtomicUsize::new(0));
        let response = guarded(state, called.clone())
            .oneshot(request(auth, id))
            .await
            .unwrap();
        assert_eq!(
            response.status().as_u16(),
            expected,
            "{auth} {id} {scenario}"
        );
        assert_eq!(called.load(Ordering::SeqCst), usize::from(expected == 200));
        let body = to_bytes(response.into_body(), 1024).await.unwrap();
        assert_eq!(body.as_ref() == b"protected", expected == 200);
    }
    let state = AppState::new(format!("{base}/axum-shared"), fixture_session).unwrap();
    let called = Arc::new(AtomicUsize::new(0));
    let app = guarded(state, called.clone());
    // Concurrent callers share configuration, never credentials or cached decisions.
    let (owner, viewer) = tokio::join!(
        app.clone()
            .oneshot(request("Bearer host-owner", "project_2")),
        app.clone()
            .oneshot(request("Bearer host-viewer", "project_2")),
    );
    assert_eq!(owner.unwrap().status(), StatusCode::OK);
    assert_eq!(viewer.unwrap().status(), StatusCode::FORBIDDEN);
    let mut duplicate = request("Bearer host-owner", "project_1");
    duplicate
        .headers_mut()
        .append("authorization", "Bearer host-viewer".parse().unwrap());
    assert_eq!(
        app.oneshot(duplicate).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(called.load(Ordering::SeqCst), 1);
}

/// Requests from different callers reuse pooled upstream connections; credentials still differ.
#[tokio::test]
async fn callers_share_one_upstream_connection_pool() {
    const ALLOW: &str = r#"{"allowed":true,"code":"ALLOWED"}"#;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let connections = Arc::new(AtomicUsize::new(0));
    let credentials = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (accepted, seen) = (connections.clone(), credentials.clone());
    let upstream = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            accepted.fetch_add(1, Ordering::SeqCst);
            let seen = seen.clone();
            // Keep-alive: answer every request on this connection until the client closes it.
            tokio::spawn(async move {
                let mut bytes = Vec::new();
                let mut chunk = [0; 2048];
                loop {
                    let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") else {
                        let n = socket.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        bytes.extend_from_slice(&chunk[..n]);
                        continue;
                    };
                    let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                    let length: usize = headers
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length: "))
                        .unwrap()
                        .parse()
                        .unwrap();
                    if bytes.len() < end + 4 + length {
                        let n = socket.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        bytes.extend_from_slice(&chunk[..n]);
                        continue;
                    }
                    let auth = headers
                        .lines()
                        .find_map(|l| l.strip_prefix("authorization: "))
                        .map(str::to_owned);
                    seen.lock().unwrap().push(auth);
                    bytes.drain(..end + 4 + length);
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{ALLOW}",
                        ALLOW.len()
                    );
                    if socket.write_all(reply.as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    let called = Arc::new(AtomicUsize::new(0));
    let app = guarded(
        AppState::new(base, fixture_session).unwrap(),
        called.clone(),
    );
    for auth in [
        "Bearer host-owner",
        "Bearer host-viewer",
        "Bearer host-owner",
    ] {
        let response = app.clone().oneshot(request(auth, "project_1")).await;
        assert_eq!(response.unwrap().status(), StatusCode::OK);
    }
    upstream.abort();
    assert_eq!(called.load(Ordering::SeqCst), 3);
    assert_eq!(connections.load(Ordering::SeqCst), 1);
    assert_eq!(
        *credentials.lock().unwrap(),
        [
            Some("bearer token-owner".to_owned()),
            Some("bearer token-viewer".to_owned()),
            Some("bearer token-owner".to_owned()),
        ]
    );
}

#[tokio::test(flavor = "current_thread")]
async fn asynchronous_request_drop_closes_pending_upstream() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let upstream = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut bytes = Vec::new();
        let mut chunk = [0; 2048];
        loop {
            let n = socket.read(&mut chunk).await.unwrap();
            assert_ne!(n, 0);
            bytes.extend_from_slice(&chunk[..n]);
            if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                let length: usize = headers
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length: "))
                    .unwrap()
                    .parse()
                    .unwrap();
                if bytes.len() >= end + 4 + length {
                    break;
                }
            }
        }
        started_tx.send(()).unwrap();
        // No response until cancellation. EOF proves cancellation reaches the socket.
        let n = tokio::time::timeout(Duration::from_secs(1), socket.read(&mut chunk))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(n, 0);
        let _ = socket.shutdown().await;
    });
    let called = Arc::new(AtomicUsize::new(0));
    let app = guarded(
        AppState::new(base, fixture_session).unwrap(),
        called.clone(),
    );
    let task = tokio::spawn(app.oneshot(request("Bearer host-owner", "project_1")));
    tokio::time::timeout(Duration::from_secs(1), started_rx)
        .await
        .unwrap()
        .unwrap();
    // This timer runs on the same single-threaded runtime as the pending request.
    tokio::time::timeout(
        Duration::from_millis(100),
        tokio::time::sleep(Duration::from_millis(5)),
    )
    .await
    .unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    upstream.await.unwrap();
    assert_eq!(called.load(Ordering::SeqCst), 0);
}
