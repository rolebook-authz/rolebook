//! Caller-scoped Rolebook authorization for Axum. No decisions or caller credentials are cached.
use axum::{
    Router,
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::get,
};
use rolebook::{Client, Decision, ResourceRef, reqwest};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

type Verification = Pin<Box<dyn Future<Output = Option<String>> + Send>>;
type Verifier = Arc<dyn Fn(HeaderMap) -> Verification + Send + Sync>;

/// Application configuration, one shared HTTP connection pool and a host-owned verifier.
/// Never stores caller credentials or decisions.
#[derive(Clone)]
pub struct AppState {
    base_url: Arc<str>,
    http: reqwest::Client,
    verify: Verifier,
}
impl AppState {
    /// The verifier must authenticate the host session and return the same caller's
    /// Sharing bearer credential. Return None on missing/invalid sessions. Never
    /// derive identity from unsigned actor/tenant headers or substitute a service token.
    pub fn new<F, Fut>(base_url: impl Into<String>, verify: F) -> Result<Self, rolebook::Error>
    where
        F: Fn(HeaderMap) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Option<String>> + Send + 'static,
    {
        // One pool for all callers. The SDK cannot reconfigure an injected client, so refuse
        // redirects and reqwest retries here, and add no cookie store or default credentials.
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map_err(|_| rolebook::Error::Configuration("HTTP client initialization failed"))?;
        Ok(Self {
            base_url: base_url.into().into(),
            http,
            verify: Arc::new(move |headers| Box::pin(verify(headers))),
        })
    }
}

/// Apply only to the fixed `/projects/{id}` route, whose sole path parameter is the ID.
/// Dropping this future drops the pending SDK HTTP request; no detached task is spawned.
pub async fn require_read(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let token = (state.verify)(request.headers().clone())
        .await
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if token.is_empty() {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let mut authorization =
        HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| StatusCode::UNAUTHORIZED)?;
    authorization.set_sensitive(true);
    let mut headers = HeaderMap::new();
    headers.insert("authorization", authorization);
    // A cheap caller-scoped SDK client over the shared pool; the SDK timeout applies per request.
    let client = Client::builder(state.base_url.as_ref())
        .http_client(state.http.clone())
        .headers(headers)
        .timeout(Duration::from_secs(3))
        .max_attempts(1)
        .build()
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    match client
        .authorize(&ResourceRef::new("project", id), "read")
        .await
    {
        Ok(Decision::Allowed) => Ok(next.run(request).await),
        Ok(Decision::Denied(_)) => Err(StatusCode::FORBIDDEN),
        Err(_) => Err(StatusCode::SERVICE_UNAVAILABLE),
    }
}

pub fn app(state: AppState) -> Router {
    Router::new()
        .route("/projects/{id}", get(|| async { "protected project data" }))
        .route_layer(middleware::from_fn_with_state(state, require_read))
}

/// Fake host authentication for the loopback fixture only. Replace in real hosts.
pub async fn fixture_session(headers: HeaderMap) -> Option<String> {
    // Reject duplicate credentials instead of selecting an ambiguous identity.
    if headers.get_all("authorization").iter().count() != 1 {
        return None;
    }
    match headers.get("authorization")?.to_str().ok()? {
        "Bearer host-owner" => Some("token-owner".into()),
        "Bearer host-viewer" => Some("token-viewer".into()),
        _ => None,
    }
}
