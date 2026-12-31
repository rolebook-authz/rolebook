//! Client for the Rolebook decision service (`rolebook/decision-service/v1`).
//!
//! Rolebook Core, running inside the decision service, is the only evaluator. This module only
//! sends checks over HTTP and classifies the answers. Every answer it cannot prove consistent
//! with the wire contract is [`DecisionOutcome::Unavailable`], never a denial and never an allow.
//!
//! A remote [`DecisionOutcome::Allowed`] is an observation at the decision point. It never fences
//! a later SQL write: a protected write still needs its own transactional check.

use crate::{Error, ResourceRef};
use reqwest::{
    StatusCode, Url,
    header::{ACCEPT, ACCEPT_ENCODING, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue},
};
use serde::{
    Deserialize, Deserializer, Serialize,
    de::{self, MapAccess, SeqAccess, Visitor},
};
use serde_json::{Map, Number, Value, json};
use std::{collections::HashSet, fmt, sync::Arc, time::Duration};

/// The decision-service media type, sent as `Content-Type` and `Accept` and required on every
/// response.
pub const DECISION_MEDIA_TYPE: &str = "application/vnd.rolebook.decision-service.v1+json";
const CONTRACT: &str = "rolebook/decision-service/v1";
const SEMANTIC_PROFILE: &str = "rolebook/core-v4";
const SCALAR_PROFILE: &str = "rolebook/scalars-p1/v1";
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_BATCH: usize = 100;
const MAX_AUTHORIZATION_BYTES: usize = 8192;

/// One check: may `subject` perform `action` on `resource` (optionally on one `field`)?
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckRequest {
    pub subject: ResourceRef,
    pub resource: ResourceRef,
    pub action: String,
    /// A concrete field path. `None` is a resource-wide check and is omitted from the wire.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
}

impl CheckRequest {
    pub fn new(subject: ResourceRef, resource: ResourceRef, action: impl Into<String>) -> Self {
        Self {
            subject,
            resource,
            action: action.into(),
            field: None,
        }
    }
    /// Check one concrete field instead of the whole resource.
    pub fn with_field(mut self, field: impl Into<String>) -> Self {
        self.field = Some(field.into());
        self
    }
}

/// One batch item: a caller-chosen id (`[A-Za-z0-9._-]{1,64}`, unique in the batch) and its check.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BatchCheck {
    pub id: String,
    pub check: CheckRequest,
}

impl BatchCheck {
    pub fn new(id: impl Into<String>, check: CheckRequest) -> Self {
        Self {
            id: id.into(),
            check,
        }
    }
}

/// A request refused locally, before any network I/O. Nothing was sent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InputError(&'static str);

impl InputError {
    pub fn message(&self) -> &'static str {
        self.0
    }
}
impl fmt::Display for InputError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "rolebook: invalid decision request: {}", self.0)
    }
}
impl std::error::Error for InputError {}

/// A completed Core decision code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DecisionCode {
    Allowed,
    ExplicitDeny,
    NotGranted,
}

impl DecisionCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Allowed => "ALLOWED",
            Self::ExplicitDeny => "EXPLICIT_DENY",
            Self::NotGranted => "NOT_GRANTED",
        }
    }
    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "ALLOWED" => Self::Allowed,
            "EXPLICIT_DENY" => Self::ExplicitDeny,
            "NOT_GRANTED" => Self::NotGranted,
            _ => return None,
        })
    }
}

/// A no-decision error code of the v1 contract, with the HTTP status the contract binds it to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum DecisionErrorCode {
    RouteNotFound,
    MethodNotAllowed,
    Unauthenticated,
    Forbidden,
    SubjectOrResourceUnavailable,
    RequestTooLarge,
    UnsupportedMedia,
    MalformedInput,
    UnsupportedProfile,
    UnsupportedModel,
    UnsupportedFreshness,
    ScopeBusy,
    ServiceBusy,
    AuthenticationUnavailable,
    AuthorityUnavailable,
    AuthorityInvalid,
    ConfigurationChanged,
    ClockUnavailable,
    DeadlineExceeded,
    InternalFault,
}

const ERROR_CODES: [(DecisionErrorCode, &str, u16); 20] = {
    use DecisionErrorCode::*;
    [
        (RouteNotFound, "route_not_found", 404),
        (MethodNotAllowed, "method_not_allowed", 405),
        (Unauthenticated, "unauthenticated", 401),
        (Forbidden, "forbidden", 403),
        (
            SubjectOrResourceUnavailable,
            "subject_or_resource_unavailable",
            403,
        ),
        (RequestTooLarge, "request_too_large", 413),
        (UnsupportedMedia, "unsupported_media", 415),
        (MalformedInput, "malformed_input", 400),
        (UnsupportedProfile, "unsupported_profile", 400),
        (UnsupportedModel, "unsupported_model", 400),
        (UnsupportedFreshness, "unsupported_freshness", 400),
        (ScopeBusy, "scope_busy", 429),
        (ServiceBusy, "service_busy", 503),
        (AuthenticationUnavailable, "authentication_unavailable", 503),
        (AuthorityUnavailable, "authority_unavailable", 503),
        (AuthorityInvalid, "authority_invalid", 503),
        (ConfigurationChanged, "configuration_changed", 503),
        (ClockUnavailable, "clock_unavailable", 503),
        (DeadlineExceeded, "deadline_exceeded", 504),
        (InternalFault, "internal_fault", 500),
    ]
};

impl DecisionErrorCode {
    pub fn as_str(&self) -> &'static str {
        ERROR_CODES
            .iter()
            .find(|(code, _, _)| code == self)
            .map_or("", |(_, name, _)| name)
    }
    /// The HTTP status the contract binds this error to.
    pub fn status(&self) -> u16 {
        ERROR_CODES
            .iter()
            .find(|(code, _, _)| code == self)
            .map_or(0, |(_, _, status)| *status)
    }
    /// Whether the code may appear as a per-item result inside a completed batch.
    pub fn is_item_error(&self) -> bool {
        matches!(
            self,
            Self::SubjectOrResourceUnavailable
                | Self::AuthorityUnavailable
                | Self::AuthorityInvalid
                | Self::ScopeBusy
                | Self::DeadlineExceeded
                | Self::InternalFault
        )
    }
    fn parse(value: &str) -> Option<Self> {
        ERROR_CODES
            .iter()
            .find(|(_, name, _)| *name == value)
            .map(|(code, _, _)| *code)
    }
}

/// The policy a decision was evaluated against.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecisionPolicy {
    pub model_id: String,
    pub policy_generation: String,
    /// 64 lowercase hex digits.
    pub digest: String,
}

/// A completed Core decision, as observed at the decision point.
///
/// `observed_at_ms` is when the authority inputs were observed and `evaluated_at_ms` when Core
/// evaluated them (wall clock, milliseconds). This is an observation, not a transaction fence: it
/// never protects a later SQL write.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteDecision {
    pub code: DecisionCode,
    /// The service's request id (for a batch item, the batch's request id).
    pub request_id: String,
    pub policy: DecisionPolicy,
    pub observed_at_ms: u64,
    pub evaluated_at_ms: u64,
}

/// A well-formed no-decision from the service: nothing was decided.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NoDecision {
    pub error: DecisionErrorCode,
    /// The HTTP status of a whole-envelope no-decision; `None` for a batch item.
    pub status: Option<u16>,
    /// Absent only for the documented 500 `internal_fault` without a request id.
    pub request_id: Option<String>,
}

/// Why no decision could be proven. None of these is a denial.
#[derive(Clone, Debug)]
#[non_exhaustive]
pub enum UnavailableCause {
    /// Connecting, sending or reading failed.
    Transport(Arc<reqwest::Error>),
    /// The per-call timeout elapsed.
    Timeout,
    /// The service answered with a redirect, or an injected HTTP client followed one.
    Redirect,
    /// The response exceeded the configured byte limit.
    ResponseTooLarge,
    /// The response violated the wire contract.
    Protocol(&'static str),
}

impl fmt::Display for UnavailableCause {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Transport(_) => f.write_str("rolebook: decision service transport failed"),
            Self::Timeout => f.write_str("rolebook: decision service timed out"),
            Self::Redirect => f.write_str("rolebook: decision service redirect refused"),
            Self::ResponseTooLarge => f.write_str("rolebook: decision response exceeds limit"),
            Self::Protocol(message) => {
                write!(f, "rolebook: invalid decision response: {message}")
            }
        }
    }
}
impl std::error::Error for UnavailableCause {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Transport(e) => Some(e.as_ref()),
            _ => None,
        }
    }
}

/// Why [`DecisionOutcome::enforce`] or a batch enforcement refused. Every outcome other than
/// [`DecisionOutcome::Allowed`] refuses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Refused {
    Denied(DecisionCode),
    NoDecision(DecisionErrorCode),
    Unavailable,
    /// The requested batch item id is not part of the batch.
    UnknownItem,
    /// The batch holds no items, so it proves no decision.
    EmptyBatch,
}

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Denied(code) => write!(f, "rolebook: denied ({})", code.as_str()),
            Self::NoDecision(error) => write!(f, "rolebook: no decision ({})", error.as_str()),
            Self::Unavailable => f.write_str("rolebook: decision unavailable"),
            Self::UnknownItem => f.write_str("rolebook: unknown batch item"),
            Self::EmptyBatch => f.write_str("rolebook: empty batch"),
        }
    }
}
impl std::error::Error for Refused {}

/// The outcome of one check.
///
/// Only `Allowed` permits. A remote `Allowed` is an observation at the decision point; it never
/// fences a later SQL write.
#[must_use = "an outcome must be enforced; only Allowed permits"]
#[derive(Clone, Debug)]
pub enum DecisionOutcome {
    /// A completed decision with code `ALLOWED`.
    Allowed(RemoteDecision),
    /// A completed decision with code `EXPLICIT_DENY` or `NOT_GRANTED`.
    Denied(RemoteDecision),
    /// The service answered with a well-formed no-decision.
    NoDecision(NoDecision),
    /// No decision could be proven: transport, timeout, redirect or contract violation.
    Unavailable(UnavailableCause),
}

impl DecisionOutcome {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allowed(_))
    }
    /// Fail closed: `Ok(())` only for [`DecisionOutcome::Allowed`].
    pub fn enforce(&self) -> Result<(), Refused> {
        match self {
            Self::Allowed(_) => Ok(()),
            Self::Denied(decision) => Err(Refused::Denied(decision.code)),
            Self::NoDecision(no) => Err(Refused::NoDecision(no.error)),
            Self::Unavailable(_) => Err(Refused::Unavailable),
        }
    }
}

/// One item of a completed batch. Its outcome is never `Unavailable`.
#[derive(Clone, Debug)]
pub struct BatchItem {
    pub id: String,
    pub outcome: DecisionOutcome,
}

/// The outcome of a batch: per-item results, or one whole-envelope outcome.
#[must_use = "an outcome must be enforced; only Allowed items permit"]
#[derive(Clone, Debug)]
pub enum BatchOutcome {
    /// One result per requested item, exactly in input order.
    Completed {
        request_id: String,
        items: Vec<BatchItem>,
    },
    /// The whole batch was refused; no item was decided.
    NoDecision(NoDecision),
    /// No decision could be proven for any item.
    Unavailable(UnavailableCause),
}

impl BatchOutcome {
    /// The outcome of one item, if the batch completed and contains `id`.
    pub fn item(&self, id: &str) -> Option<&DecisionOutcome> {
        match self {
            Self::Completed { items, .. } => items
                .iter()
                .find(|item| item.id == id)
                .map(|item| &item.outcome),
            _ => None,
        }
    }
    /// Fail closed for one item: `Ok(())` only if the batch completed and that item is `Allowed`.
    pub fn enforce_item(&self, id: &str) -> Result<(), Refused> {
        match self {
            Self::Completed { .. } => self.item(id).ok_or(Refused::UnknownItem)?.enforce(),
            Self::NoDecision(no) => Err(Refused::NoDecision(no.error)),
            Self::Unavailable(_) => Err(Refused::Unavailable),
        }
    }
    /// Fail closed for the whole batch: `Ok(())` only if the batch holds at least one item and
    /// every item is `Allowed`. An empty batch proves nothing and is [`Refused::EmptyBatch`]. The
    /// first refusing item, in input order, is reported.
    pub fn enforce_all(&self) -> Result<(), Refused> {
        match self {
            Self::Completed { items, .. } if items.is_empty() => Err(Refused::EmptyBatch),
            Self::Completed { items, .. } => {
                items.iter().try_for_each(|item| item.outcome.enforce())
            }
            Self::NoDecision(no) => Err(Refused::NoDecision(no.error)),
            Self::Unavailable(_) => Err(Refused::Unavailable),
        }
    }
}

/// Builder for [`DecisionClient`].
pub struct DecisionClientBuilder {
    base: String,
    token: Option<String>,
    http: Option<reqwest::Client>,
    timeout: Duration,
    max_bytes: usize,
}

impl fmt::Debug for DecisionClientBuilder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DecisionClientBuilder")
            .field("base", &self.base)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .field("shared_http_client", &self.http.is_some())
            .field("timeout", &self.timeout)
            .field("max_response_bytes", &self.max_bytes)
            .finish()
    }
}

impl DecisionClientBuilder {
    /// The bearer credential sent as `Authorization: Bearer <token>` (`[A-Za-z0-9._~+/-]+=*`).
    pub fn bearer_token(mut self, token: impl Into<String>) -> Self {
        self.token = Some(token.into());
        self
    }
    /// Send requests through a caller-owned `reqwest::Client` (one connection pool for many
    /// credentials). Build it with `redirect(reqwest::redirect::Policy::none())`: a redirect
    /// response, or a response from any URL other than the requested endpoint, is
    /// [`UnavailableCause::Redirect`], but a client that follows redirects has already sent the
    /// request to the target. Disable automatic decompression with
    /// `.no_gzip().no_brotli().no_deflate().no_zstd()` so the SDK can reject encoded responses.
    /// The per-call timeout and response limit still apply.
    pub fn http_client(mut self, client: reqwest::Client) -> Self {
        self.http = Some(client);
        self
    }
    /// The whole-call timeout (connect, send and read). Default two seconds; one attempt.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }
    /// The response size limit, enforced while reading. Default 1 MiB; at most 64 MiB.
    pub fn max_response_bytes(mut self, bytes: usize) -> Self {
        self.max_bytes = bytes;
        self
    }
    pub fn build(self) -> Result<DecisionClient, Error> {
        let url = Url::parse(&self.base).map_err(|_| Error::Configuration("invalid base URL"))?;
        let authority = self
            .base
            .split_once("://")
            .map(|(_, v)| v.split('/').next().unwrap_or(""));
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || authority.is_some_and(|s| s.contains('@'))
        {
            return Err(Error::Configuration(
                "base URL must be HTTP(S) without credentials, query or fragment",
            ));
        }
        if self.timeout.is_zero() || !(1..=64 * 1024 * 1024).contains(&self.max_bytes) {
            return Err(Error::Configuration("invalid timeout or response limit"));
        }
        let token = self
            .token
            .ok_or(Error::Configuration("a bearer token is required"))?;
        let header = format!("Bearer {token}");
        if !valid_token(&token) || header.len() > MAX_AUTHORIZATION_BYTES {
            return Err(Error::Configuration("invalid bearer token"));
        }
        let mut authorization = HeaderValue::from_str(&header)
            .map_err(|_| Error::Configuration("invalid bearer token"))?;
        authorization.set_sensitive(true);
        let http = match self.http {
            Some(http) => http,
            None => reqwest::Client::builder()
                .no_gzip()
                .no_brotli()
                .no_deflate()
                .no_zstd()
                .timeout(self.timeout)
                .connect_timeout(self.timeout)
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()
                .map_err(|_| Error::Configuration("HTTP client initialization failed"))?,
        };
        Ok(DecisionClient {
            base: url.as_str().trim_end_matches('/').into(),
            http,
            authorization,
            timeout: self.timeout,
            max_bytes: self.max_bytes,
        })
    }
}

fn valid_token(token: &str) -> bool {
    let body = token.trim_end_matches('=');
    !body.is_empty()
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._~+/-".contains(&b))
}

/// An HTTP client for `rolebook/decision-service/v1`.
///
/// Each call makes exactly one attempt. Only invalid local input is an `Err`; every network,
/// timeout, redirect or protocol failure is [`DecisionOutcome::Unavailable`], never a denial.
/// A remote `Allowed` is an observation at the decision point and never fences a later SQL
/// write. Cheap to clone; `Send + Sync`.
#[derive(Clone)]
pub struct DecisionClient {
    base: String,
    http: reqwest::Client,
    authorization: HeaderValue,
    timeout: Duration,
    max_bytes: usize,
}

impl fmt::Debug for DecisionClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DecisionClient")
            .field("base", &self.base)
            .field("token", &"<redacted>")
            .field("timeout", &self.timeout)
            .field("max_response_bytes", &self.max_bytes)
            .finish()
    }
}

impl DecisionClient {
    /// Start configuring a client for the service mounted at `base_url` (without `/v1`).
    pub fn builder(base_url: impl Into<String>) -> DecisionClientBuilder {
        DecisionClientBuilder {
            base: base_url.into(),
            token: None,
            http: None,
            timeout: Duration::from_secs(2),
            max_bytes: 1024 * 1024,
        }
    }

    /// `POST {base}/v1/scopes/{scope_id}/decisions:check`.
    ///
    /// `Err` only for invalid local input, before any I/O.
    pub async fn check(
        &self,
        scope_id: &str,
        check: &CheckRequest,
    ) -> Result<DecisionOutcome, InputError> {
        validate_scope(scope_id)?;
        validate_check(check)?;
        let mut body = envelope();
        body.insert("check".into(), check_value(check));
        let response = match self.exchange(scope_id, "check", Value::Object(body)).await {
            Ok(response) => response,
            Err(cause) => return Ok(DecisionOutcome::Unavailable(cause)),
        };
        Ok(parse_single(&response).unwrap_or_else(DecisionOutcome::Unavailable))
    }

    /// `POST {base}/v1/scopes/{scope_id}/decisions:checkBatch` with 1..100 uniquely identified
    /// items. A completed batch has exactly the requested ids in input order, or it is
    /// [`BatchOutcome::Unavailable`].
    ///
    /// `Err` only for invalid local input, before any I/O.
    pub async fn check_batch(
        &self,
        scope_id: &str,
        items: &[BatchCheck],
    ) -> Result<BatchOutcome, InputError> {
        validate_scope(scope_id)?;
        if items.is_empty() || items.len() > MAX_BATCH {
            return Err(InputError("a batch has 1 to 100 items"));
        }
        let mut seen = HashSet::new();
        for item in items {
            if !valid_item_id(&item.id) {
                return Err(InputError("batch item id must match [A-Za-z0-9._-]{1,64}"));
            }
            if !seen.insert(item.id.as_str()) {
                return Err(InputError("batch item ids must be unique"));
            }
            validate_check(&item.check)?;
        }
        let mut body = envelope();
        body.insert(
            "checks".into(),
            Value::Array(
                items
                    .iter()
                    .map(|item| json!({ "id": item.id, "check": check_value(&item.check) }))
                    .collect(),
            ),
        );
        let response = match self
            .exchange(scope_id, "checkBatch", Value::Object(body))
            .await
        {
            Ok(response) => response,
            Err(cause) => return Ok(BatchOutcome::Unavailable(cause)),
        };
        let ids: Vec<&str> = items.iter().map(|item| item.id.as_str()).collect();
        Ok(parse_batch(&response, &ids).unwrap_or_else(BatchOutcome::Unavailable))
    }

    async fn exchange(
        &self,
        scope_id: &str,
        operation: &str,
        body: Value,
    ) -> Result<WireResponse, UnavailableCause> {
        let endpoint = Url::parse(&format!(
            "{}/v1/scopes/{scope_id}/decisions:{operation}",
            self.base
        ))
        .map_err(|_| UnavailableCause::Protocol("invalid endpoint URL"))?;
        let bytes = serde_json::to_vec(&body)
            .map_err(|_| UnavailableCause::Protocol("request serialization failed"))?;
        let exchange = async {
            let mut response = self
                .http
                .post(endpoint.clone())
                .timeout(self.timeout)
                .header(AUTHORIZATION, self.authorization.clone())
                .header(CONTENT_TYPE, HeaderValue::from_static(DECISION_MEDIA_TYPE))
                .header(ACCEPT, HeaderValue::from_static(DECISION_MEDIA_TYPE))
                .header(ACCEPT_ENCODING, "identity")
                .body(bytes)
                .send()
                .await
                .map_err(transport)?;
            // The default client never follows redirects; an injected one might. An answer from
            // any other URL is not an answer from the configured endpoint.
            if response.url() != &endpoint || response.status().is_redirection() {
                return Err(UnavailableCause::Redirect);
            }
            if response
                .content_length()
                .is_some_and(|length| length > self.max_bytes as u64)
            {
                return Err(UnavailableCause::ResponseTooLarge);
            }
            let status = response.status();
            let headers = response.headers().clone();
            let mut raw = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(transport)? {
                if chunk.len() > self.max_bytes - raw.len() {
                    return Err(UnavailableCause::ResponseTooLarge);
                }
                raw.extend_from_slice(&chunk);
            }
            Ok(WireResponse {
                status,
                headers,
                body: raw,
            })
        };
        tokio::time::timeout(self.timeout, exchange)
            .await
            .unwrap_or(Err(UnavailableCause::Timeout))
    }
}

fn transport(error: reqwest::Error) -> UnavailableCause {
    if error.is_timeout() {
        UnavailableCause::Timeout
    } else {
        UnavailableCause::Transport(Arc::new(error.without_url()))
    }
}

fn envelope() -> Map<String, Value> {
    let mut body = Map::new();
    body.insert("contract".into(), CONTRACT.into());
    body.insert("semanticProfile".into(), SEMANTIC_PROFILE.into());
    body.insert("scalarProfile".into(), SCALAR_PROFILE.into());
    body.insert("model".into(), json!({ "kind": "current" }));
    body.insert("freshness".into(), json!({ "kind": "captured_inputs" }));
    body
}

fn check_value(check: &CheckRequest) -> Value {
    let mut value = json!({
        "subject": { "type": check.subject.r#type, "id": check.subject.id },
        "resource": { "type": check.resource.r#type, "id": check.resource.id },
        "action": check.action,
    });
    if let Some(field) = &check.field {
        value["field"] = Value::String(field.clone());
    }
    value
}

fn validate_scope(scope_id: &str) -> Result<(), InputError> {
    let bytes = scope_id.as_bytes();
    let valid = (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-');
    if valid {
        Ok(())
    } else {
        Err(InputError(
            "scope id must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}",
        ))
    }
}

fn valid_item_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn safe_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphabetic()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && !matches!(name, "__proto__" | "prototype" | "constructor")
}

fn valid_field(field: &str) -> bool {
    field.len() <= 512
        && field
            .split('.')
            .enumerate()
            .all(|(index, segment)| index < 16 && safe_name(segment))
}

fn validate_ref(reference: &ResourceRef) -> Result<(), InputError> {
    if !safe_name(&reference.r#type) || reference.id.is_empty() {
        return Err(InputError(
            "subject and resource need a valid type and an id",
        ));
    }
    if reference.id.encode_utf16().count() > 128 {
        return Err(InputError("an id has at most 128 UTF-16 code units"));
    }
    Ok(())
}

fn validate_check(check: &CheckRequest) -> Result<(), InputError> {
    validate_ref(&check.subject)?;
    validate_ref(&check.resource)?;
    if !safe_name(&check.action) {
        return Err(InputError("invalid action name"));
    }
    if check
        .field
        .as_deref()
        .is_some_and(|field| !valid_field(field))
    {
        return Err(InputError("invalid field path"));
    }
    Ok(())
}

// ---- Response classification -------------------------------------------------------------

struct WireResponse {
    status: StatusCode,
    headers: HeaderMap,
    body: Vec<u8>,
}

type Parsed<T> = Result<T, UnavailableCause>;

fn fail<T>(message: &'static str) -> Parsed<T> {
    Err(UnavailableCause::Protocol(message))
}

/// A JSON value whose objects never repeat a key at any depth.
struct StrictValue(Value);

impl<'de> Deserialize<'de> for StrictValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(StrictVisitor).map(StrictValue)
    }
}

struct StrictVisitor;

impl<'de> Visitor<'de> for StrictVisitor {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(Value::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(Value::Number(v.into()))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(Value::Number(v.into()))
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
        Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| E::custom("non-finite number"))
    }
    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(Value::String(v.into()))
    }
    fn visit_string<E>(self, v: String) -> Result<Value, E> {
        Ok(Value::String(v))
    }
    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut values = Vec::new();
        while let Some(StrictValue(value)) = seq.next_element()? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut object = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if object.contains_key(&key) {
                return Err(de::Error::custom("duplicate member"));
            }
            let StrictValue(value) = map.next_value()?;
            object.insert(key, value);
        }
        Ok(Value::Object(object))
    }
}

fn single_header<'a>(headers: &'a HeaderMap, name: &str) -> Parsed<Option<&'a str>> {
    let mut values = headers.get_all(name).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return fail("repeated response header");
    }
    match first.to_str() {
        Ok(value) => Ok(Some(value)),
        Err(_) => fail("non-ASCII response header"),
    }
}

fn closed<'a>(value: &'a Value, keys: &[&str]) -> Parsed<&'a Map<String, Value>> {
    let Some(object) = value.as_object() else {
        return fail("not an object");
    };
    if object.len() != keys.len() || !keys.iter().all(|key| object.contains_key(*key)) {
        return fail("unexpected members");
    }
    Ok(object)
}

fn safe_integer(value: &Value) -> Parsed<u64> {
    match value.as_u64() {
        Some(n) if n <= MAX_SAFE_INTEGER => Ok(n),
        _ => fail("timestamp is not a safe nonnegative integer"),
    }
}

fn printable(value: &Value) -> Parsed<String> {
    match value.as_str() {
        Some(s)
            if (1..=128).contains(&s.len()) && s.bytes().all(|b| (0x20..=0x7e).contains(&b)) =>
        {
            Ok(s.into())
        }
        _ => fail("policy identifier is not printable ASCII"),
    }
}

fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn parse_decision(
    value: &Value,
    with_request_id: bool,
    request_id: &str,
) -> Parsed<DecisionOutcome> {
    let keys: &[&str] = if with_request_id {
        &[
            "kind",
            "allowed",
            "code",
            "policy",
            "consistency",
            "requestId",
        ]
    } else {
        &["kind", "allowed", "code", "policy", "consistency"]
    };
    let record = closed(value, keys)?;
    let Some(allowed) = record["allowed"].as_bool() else {
        return fail("allowed is not a boolean");
    };
    let Some(code) = record["code"].as_str().and_then(DecisionCode::parse) else {
        return fail("unknown decision code");
    };
    if allowed != (code == DecisionCode::Allowed) {
        return fail("allowed contradicts code");
    }
    let policy = closed(
        &record["policy"],
        &["modelId", "policyGeneration", "digest"],
    )?;
    let digest = match policy["digest"].as_str() {
        Some(digest) if is_lower_hex(digest, 64) => digest.to_owned(),
        _ => return fail("bad policy digest"),
    };
    let consistency = closed(
        &record["consistency"],
        &["kind", "observedAtMs", "evaluatedAtMs"],
    )?;
    if consistency["kind"] != "captured_inputs" {
        return fail("unknown consistency");
    }
    let observed_at_ms = safe_integer(&consistency["observedAtMs"])?;
    let evaluated_at_ms = safe_integer(&consistency["evaluatedAtMs"])?;
    if observed_at_ms > evaluated_at_ms {
        return fail("observed after evaluated");
    }
    let decision = RemoteDecision {
        code,
        request_id: request_id.into(),
        policy: DecisionPolicy {
            model_id: printable(&policy["modelId"])?,
            policy_generation: printable(&policy["policyGeneration"])?,
            digest,
        },
        observed_at_ms,
        evaluated_at_ms,
    };
    Ok(if allowed {
        DecisionOutcome::Allowed(decision)
    } else {
        DecisionOutcome::Denied(decision)
    })
}

fn parse_error(value: &Value) -> Parsed<DecisionErrorCode> {
    match value.as_str().and_then(DecisionErrorCode::parse) {
        Some(code) => Ok(code),
        None => fail("unknown error code"),
    }
}

/// The checks every response shares: media type, no-store, identity encoding, JSON object, request
/// id agreement.
fn parse_envelope(response: &WireResponse) -> Parsed<(Value, Option<String>)> {
    match single_header(&response.headers, "content-type")? {
        Some(media) if media.eq_ignore_ascii_case(DECISION_MEDIA_TYPE) => {}
        _ => return fail("unknown contract or media type"),
    }
    if single_header(&response.headers, "cache-control")? != Some("no-store") {
        return fail("response is cacheable");
    }
    // Zero or one Content-Encoding, and only `identity`: the body is parsed as sent.
    match single_header(&response.headers, "content-encoding")? {
        None => {}
        Some(encoding) if encoding.eq_ignore_ascii_case("identity") => {}
        Some(_) => return fail("unsupported content encoding"),
    }
    let Ok(StrictValue(value)) = serde_json::from_slice::<StrictValue>(&response.body) else {
        return fail("body is not strict JSON");
    };
    let Some(record) = value.as_object() else {
        return fail("body is not an object");
    };
    let header = single_header(&response.headers, "x-request-id")?;
    let Some(request_id) = record.get("requestId") else {
        // The single documented exception: no request id could be generated.
        if response.status != StatusCode::INTERNAL_SERVER_ERROR
            || record.get("error") != Some(&Value::from("internal_fault"))
            || header.is_some()
        {
            return fail("missing requestId");
        }
        return Ok((value, None));
    };
    let request_id = match request_id.as_str() {
        Some(id) if is_lower_hex(id, 32) => id.to_owned(),
        _ => return fail("bad requestId"),
    };
    if header != Some(request_id.as_str()) {
        return fail("X-Request-Id disagrees with body");
    }
    Ok((value, Some(request_id)))
}

fn whole_no_decision(
    value: &Value,
    request_id: Option<String>,
    status: StatusCode,
) -> Parsed<NoDecision> {
    let keys: &[&str] = if request_id.is_some() {
        &["kind", "error", "requestId"]
    } else {
        &["kind", "error"]
    };
    let record = closed(value, keys)?;
    let error = parse_error(&record["error"])?;
    if error.status() != status.as_u16() {
        return fail("status disagrees with error");
    }
    Ok(NoDecision {
        error,
        status: Some(status.as_u16()),
        request_id,
    })
}

fn parse_single(response: &WireResponse) -> Parsed<DecisionOutcome> {
    let (value, request_id) = parse_envelope(response)?;
    match value["kind"].as_str() {
        Some("decision") => match request_id {
            Some(request_id) if response.status == StatusCode::OK => {
                parse_decision(&value, true, &request_id)
            }
            _ => fail("decision with non-200 status"),
        },
        Some("no_decision") => Ok(DecisionOutcome::NoDecision(whole_no_decision(
            &value,
            request_id,
            response.status,
        )?)),
        _ => fail("unknown response kind"),
    }
}

fn parse_batch(response: &WireResponse, ids: &[&str]) -> Parsed<BatchOutcome> {
    let (value, request_id) = parse_envelope(response)?;
    if value["kind"] == "no_decision" {
        return Ok(BatchOutcome::NoDecision(whole_no_decision(
            &value,
            request_id,
            response.status,
        )?));
    }
    let request_id = match request_id {
        Some(id) if value["kind"] == "batch" && response.status == StatusCode::OK => id,
        _ => return fail("unknown batch response"),
    };
    let batch = closed(&value, &["kind", "requestId", "results"])?;
    let Some(results) = batch["results"].as_array() else {
        return fail("bad results");
    };
    if results.len() != ids.len() {
        return fail("results do not match the requested items");
    }
    let mut items = Vec::with_capacity(results.len());
    for (entry, expected) in results.iter().zip(ids) {
        let outer = closed(entry, &["id", "result"])?;
        if outer["id"].as_str() != Some(*expected) {
            return fail("results do not match the requested items in order");
        }
        let result = &outer["result"];
        let outcome = match result.get("kind").and_then(Value::as_str) {
            Some("decision") => parse_decision(result, false, &request_id)?,
            Some("no_decision") => {
                let record = closed(result, &["kind", "error"])?;
                let error = parse_error(&record["error"])?;
                if !error.is_item_error() {
                    return fail("error is not an item error");
                }
                DecisionOutcome::NoDecision(NoDecision {
                    error,
                    status: None,
                    request_id: Some(request_id.clone()),
                })
            }
            _ => return fail("unknown result kind"),
        };
        items.push(BatchItem {
            id: (*expected).to_owned(),
            outcome,
        });
    }
    Ok(BatchOutcome::Completed { request_id, items })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_json_refuses_duplicate_members() {
        assert!(serde_json::from_slice::<StrictValue>(br#"{"a":1,"a":2}"#).is_err());
        assert!(serde_json::from_slice::<StrictValue>(br#"{"a":{"b":1,"b":1}}"#).is_err());
        assert!(serde_json::from_slice::<StrictValue>(br#"{"a":[{"b":1}],"b":2}"#).is_ok());
    }

    #[test]
    fn error_codes_round_trip() {
        for (code, name, status) in ERROR_CODES {
            assert_eq!(DecisionErrorCode::parse(name), Some(code));
            assert_eq!(code.as_str(), name);
            assert_eq!(code.status(), status);
        }
    }

    #[test]
    fn token_grammar() {
        assert!(valid_token("abc.DEF_~+/-=="));
        assert!(!valid_token(""));
        assert!(!valid_token("=="));
        assert!(!valid_token("a b"));
        assert!(!valid_token("a=b"));
    }
}
