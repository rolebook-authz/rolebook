use crate::{validation, *};
use reqwest::{
    Url,
    header::{ACCEPT, CONTENT_TYPE},
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type HeaderProvider = Arc<dyn Fn() -> Result<HeaderMap, Error> + Send + Sync>;
#[derive(Clone)]
pub struct Client {
    base: String,
    http: reqwest::Client,
    headers: HeaderMap,
    provider: Option<HeaderProvider>,
    timeout: Duration,
    attempts: u8,
    max_bytes: usize,
}
pub struct ClientBuilder {
    base: String,
    headers: HeaderMap,
    provider: Option<HeaderProvider>,
    http: Option<reqwest::Client>,
    timeout: Duration,
    attempts: u8,
    max_bytes: usize,
}
impl ClientBuilder {
    /// Send requests through a caller-owned `reqwest::Client`, so that many SDK clients (for
    /// example one per caller credential) share one connection pool and TLS configuration.
    ///
    /// The SDK still applies its own [`timeout`](Self::timeout) to every request, overriding the
    /// injected client's, and still bounds the response with
    /// [`max_response_bytes`](Self::max_response_bytes). It cannot change the injected client's
    /// redirect, retry or cookie configuration. Build it with
    /// `redirect(reqwest::redirect::Policy::none())` and `retry(reqwest::retry::never())`, and
    /// without a cookie store or default credential headers. If a response arrives from a URL
    /// other than the requested endpoint (a redirect was followed), the call fails with
    /// [`Error::Protocol`] and is never treated as a decision. Use [`crate::reqwest`] so the
    /// client type matches this crate's `reqwest` version.
    pub fn http_client(mut self, client: reqwest::Client) -> Self {
        self.http = Some(client);
        self
    }
    pub fn headers(mut self, headers: HeaderMap) -> Self {
        self.headers = headers;
        self
    }
    /// Called once per operation. Returned headers replace matching static headers only.
    /// Keep static credentials out of per-user clients and return an error for missing credentials.
    /// Must be fast and nonblocking. Retries retain the merged headers.
    pub fn header_provider(
        mut self,
        provider: impl Fn() -> Result<HeaderMap, Error> + Send + Sync + 'static,
    ) -> Self {
        self.provider = Some(Arc::new(provider));
        self
    }
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }
    pub fn max_attempts(mut self, attempts: u8) -> Self {
        self.attempts = attempts;
        self
    }
    pub fn max_response_bytes(mut self, bytes: usize) -> Self {
        self.max_bytes = bytes;
        self
    }
    pub fn build(self) -> Result<Client, Error> {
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
        if self.timeout.is_zero()
            || !(1..=5).contains(&self.attempts)
            || !(1..=64 * 1024 * 1024).contains(&self.max_bytes)
        {
            return Err(Error::Configuration(
                "invalid timeout, attempts or response limit",
            ));
        }
        let http = match self.http {
            Some(http) => http,
            None => reqwest::Client::builder()
                .timeout(self.timeout)
                .connect_timeout(self.timeout)
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()
                .map_err(|_| Error::Configuration("HTTP client initialization failed"))?,
        };
        Ok(Client {
            base: url.as_str().trim_end_matches('/').into(),
            http,
            headers: self.headers,
            provider: self.provider,
            timeout: self.timeout,
            attempts: self.attempts,
            max_bytes: self.max_bytes,
        })
    }
}
impl Client {
    pub fn builder(base: impl Into<String>) -> ClientBuilder {
        ClientBuilder {
            base: base.into(),
            headers: HeaderMap::new(),
            provider: None,
            http: None,
            timeout: Duration::from_secs(10),
            attempts: 1,
            max_bytes: 4 * 1024 * 1024,
        }
    }
    async fn call(
        &self,
        op: &str,
        body: Value,
        request_schema: &str,
        response_schema: &str,
    ) -> Result<Value, Error> {
        if !validation::valid(request_schema, &body) {
            return Err(Error::Configuration("request does not match HTTP contract"));
        }
        let bytes = serde_json::to_vec(&body)
            .map_err(|_| Error::Configuration("request serialization failed"))?;
        let mut headers = self.headers.clone();
        if let Some(provider) = &self.provider {
            headers.extend(provider()?);
        }
        for key in ["content-length", "transfer-encoding", "host"] {
            headers.remove(key);
        }
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        let endpoint = Url::parse(&format!("{}/v1/{op}", self.base))
            .map_err(|_| Error::Configuration("invalid operation URL"))?;
        let inspection = op == "sharing.explain";
        // An inspection is never retried: its ID lets the audit sink deduplicate, not the caller
        // repeat, and a retried 503 could append a second audit event.
        let attempts = if inspection || op == "sharing.delegated.narrow" {
            1
        } else {
            self.attempts
        };
        for attempt in 0..attempts {
            if attempt > 0 {
                let jitter = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .subsec_nanos() as u64
                    % 100;
                tokio::time::sleep(Duration::from_millis(
                    250 * (1u64 << (attempt - 1)) + jitter,
                ))
                .await;
            }
            // The per-request timeout also overrides any timeout on an injected client.
            let sent = self
                .http
                .post(endpoint.clone())
                .timeout(self.timeout)
                .headers(headers.clone())
                .body(bytes.clone())
                .send()
                .await;
            let mut response = match sent {
                Ok(r) => r,
                Err(e) => {
                    if attempt + 1 < attempts {
                        continue;
                    }
                    return Err(Error::Transport(e.without_url()));
                }
            };
            // The SDK's own client never follows redirects; an injected one might. An answer
            // from any other URL is not an answer from the configured endpoint.
            if response.url() != &endpoint {
                return Err(Error::Protocol("redirect followed by the HTTP client"));
            }
            let status = response.status().as_u16();
            let mut raw = Vec::new();
            let read_error = loop {
                match response.chunk().await {
                    Ok(Some(chunk)) => {
                        if chunk.len() > self.max_bytes - raw.len() {
                            return Err(Error::Protocol("response exceeds limit"));
                        }
                        raw.extend_from_slice(&chunk);
                    }
                    Ok(None) => break None,
                    Err(e) => break Some(e),
                }
            };
            if let Some(e) = read_error {
                if attempt + 1 < attempts {
                    continue;
                }
                return Err(Error::Transport(e.without_url()));
            }
            if matches!(status, 500 | 502 | 503 | 504) && attempt + 1 < attempts {
                continue;
            }
            if status != 200 {
                let parsed = validation::parse(&raw).ok();
                if inspection
                    && let Some((schema, code)) = inspection_failure(status)
                    && parsed
                        .as_ref()
                        .is_some_and(|v| validation::valid(schema, v))
                {
                    return Ok(json!({ "ok": false, "code": code }));
                }
                let value = parsed.filter(|v| validation::valid("Error", v));
                // A reason belongs to the two unavailabilities and only to them, and the
                // hierarchy unavailability is only ever an HTTP 503, from any operation.
                let value = value.filter(|v| {
                    let code = &v["error"]["code"];
                    let reasoned =
                        code == "ACCESS_LISTING_UNAVAILABLE" || code == "HIERARCHY_UNAVAILABLE";
                    reasoned == v["error"].get("reason").is_some()
                        && (code != "HIERARCHY_UNAVAILABLE" || status == 503)
                });
                if let Some(mut value) = value {
                    let error = &value["error"];
                    if status == 503 && error["code"] == "AUDIT_UNAVAILABLE" {
                        return Err(Error::AuditUnavailable {
                            status,
                            message: error["message"].as_str().unwrap_or("").into(),
                        });
                    }
                    if error["code"] == "HIERARCHY_UNAVAILABLE" {
                        return Err(Error::HierarchyUnavailable {
                            status,
                            reason: error["reason"].as_str().unwrap_or("").into(),
                            message: error["message"].as_str().unwrap_or("").into(),
                        });
                    }
                    if status == 503
                        && op == "sharing.listAccessible"
                        && error["code"] == "ACCESS_LISTING_UNAVAILABLE"
                    {
                        return Err(Error::AccessListingUnavailable {
                            status,
                            reason: error["reason"].as_str().unwrap_or("").into(),
                            message: error["message"].as_str().unwrap_or("").into(),
                        });
                    }
                    let mut error = take_field(&mut value, "error")?;
                    return Err(Error::Http {
                        status,
                        code: decode(take_field(&mut error, "code")?)?,
                        message: error["message"].as_str().unwrap_or("").into(),
                        issues: decode_optional(&mut error, "issues")?.unwrap_or_default(),
                    });
                }
                return Err(Error::Http {
                    status,
                    code: WireErrorCode::UnexpectedResponse,
                    message: String::new(),
                    issues: Vec::new(),
                });
            }
            let value = validation::parse(&raw)?;
            if !validation::valid(response_schema, &value) {
                return Err(Error::Protocol("response does not match HTTP contract"));
            }
            return Ok(value);
        }
        unreachable!("validated attempt count")
    }
    pub async fn delegated_check(
        &self,
        request: &DelegatedCheckRequest,
    ) -> Result<DelegatedCheckResult, Error> {
        decode(
            self.call(
                "sharing.delegated.check",
                serde_json::to_value(request)
                    .map_err(|_| Error::Configuration("invalid delegated request"))?,
                "DelegatedCheckRequest",
                "DelegatedCheckResult",
            )
            .await?,
        )
    }
    pub async fn delegated_issue_root(
        &self,
        request: &DelegatedIssueRootRequest,
    ) -> Result<GrantWriteResult, Error> {
        decode(
            self.call(
                "sharing.delegated.issueRoot",
                serde_json::to_value(request)
                    .map_err(|_| Error::Configuration("invalid delegated request"))?,
                "DelegatedIssueRootRequest",
                "GrantWriteResult",
            )
            .await?,
        )
    }
    pub async fn delegated_issue_child(
        &self,
        request: &DelegatedIssueChildRequest,
    ) -> Result<GrantWriteResult, Error> {
        decode(
            self.call(
                "sharing.delegated.issueChild",
                serde_json::to_value(request)
                    .map_err(|_| Error::Configuration("invalid delegated request"))?,
                "DelegatedIssueChildRequest",
                "GrantWriteResult",
            )
            .await?,
        )
    }
    pub async fn delegated_narrow(
        &self,
        request: &DelegatedNarrowRequest,
    ) -> Result<GrantWriteResult, Error> {
        decode(
            self.call(
                "sharing.delegated.narrow",
                serde_json::to_value(request)
                    .map_err(|_| Error::Configuration("invalid delegated request"))?,
                "DelegatedNarrowRequest",
                "GrantWriteResult",
            )
            .await?,
        )
    }
    pub async fn delegated_revoke(
        &self,
        request: &DelegatedRevokeRequest,
    ) -> Result<GrantWriteResult, Error> {
        decode(
            self.call(
                "sharing.delegated.revoke",
                serde_json::to_value(request)
                    .map_err(|_| Error::Configuration("invalid delegated request"))?,
                "DelegatedRevokeRequest",
                "GrantWriteResult",
            )
            .await?,
        )
    }
    pub async fn delegated_list_grants(
        &self,
        request: &DelegatedListGrantsRequest,
    ) -> Result<GrantListResult, Error> {
        decode(
            self.call(
                "sharing.delegated.listGrants",
                serde_json::to_value(request)
                    .map_err(|_| Error::Configuration("invalid delegated request"))?,
                "DelegatedListGrantsRequest",
                "GrantListResult",
            )
            .await?,
        )
    }
    pub async fn delegated_resolve_outcome(
        &self,
        request: &DelegatedResolveOutcomeRequest,
    ) -> Result<AttemptResult, Error> {
        decode(
            self.call(
                "sharing.delegated.resolveOutcome",
                serde_json::to_value(request)
                    .map_err(|_| Error::Configuration("invalid delegated request"))?,
                "DelegatedResolveOutcomeRequest",
                "AttemptResult",
            )
            .await?,
        )
    }
    pub async fn authorize(&self, resource: &ResourceRef, action: &str) -> Result<Decision, Error> {
        let mut v = self
            .call(
                "sharing.authorize",
                json!({"resource":resource,"action":action}),
                "AuthorizeRequest",
                "AuthorizeResult",
            )
            .await?;
        if v["allowed"] == true {
            Ok(Decision::Allowed)
        } else {
            Ok(Decision::Denied(decode(take_field(&mut v, "code")?)?))
        }
    }
    pub async fn permissions(&self, resource: &ResourceRef) -> Result<PermissionsResult, Error> {
        let mut v = self
            .call(
                "sharing.permissions",
                json!({"resource":resource}),
                "ResourceRequest",
                "PermissionsResult",
            )
            .await?;
        if v["ok"] == true {
            let permissions: ResourcePermissions = decode(take_field(&mut v, "permissions")?)?;
            if permissions.resource != *resource
                || !permissions.allowed.values().any(|allowed| *allowed)
                || permissions.allowed.len() != permissions.decisions.len()
                || permissions.allowed.iter().any(|(action, allowed)| {
                    permissions.decisions.get(action).map(|d| d.allowed) != Some(*allowed)
                })
            {
                return Err(Error::Protocol("inconsistent evaluated permissions"));
            }
            Ok(PermissionsResult::Evaluated(permissions))
        } else {
            Ok(PermissionsResult::Denied)
        }
    }
    pub async fn describe_access(&self, resource: &ResourceRef) -> Result<AccessResult, Error> {
        let mut v = self
            .call(
                "sharing.describeAccess",
                json!({"resource":resource}),
                "ResourceRequest",
                "DescribeAccessResult",
            )
            .await?;
        if v["ok"] == true {
            Ok(AccessResult::Described(decode(take_field(
                &mut v, "access",
            )?)?))
        } else {
            Ok(AccessResult::Denied)
        }
    }
    /// The direct description and the inherited rows in one answer; direct members and pending
    /// invitations may carry `role_unavailable`. A server that predates the operation answers
    /// `UNKNOWN_OPERATION`.
    pub async fn describe_access_details(
        &self,
        resource: &ResourceRef,
    ) -> Result<AccessDetailsResult, Error> {
        let mut v = self
            .call(
                "sharing.describeAccessDetails",
                json!({"resource":resource}),
                "ResourceRequest",
                "DescribeAccessDetailsResult",
            )
            .await?;
        if v["ok"] == true {
            Ok(AccessDetailsResult::Described(decode(take_field(
                &mut v, "access",
            )?)?))
        } else {
            Ok(AccessDetailsResult::Denied)
        }
    }
    pub async fn list_accessible(
        &self,
        resource_type: &str,
        action: &str,
        limit: u32,
        cursor: Option<&str>,
    ) -> Result<AccessiblePage, Error> {
        let mut body = json!({"type":resource_type,"action":action,"limit":limit});
        if let Some(cursor) = cursor {
            body["cursor"] = cursor.into();
        }
        decode(
            self.call(
                "sharing.listAccessible",
                body,
                "ListAccessibleRequest",
                "ListAccessibleResult",
            )
            .await?,
        )
    }
    pub async fn audit_history(
        &self,
        resource: &ResourceRef,
        limit: u32,
        cursor: Option<&str>,
    ) -> Result<AuditResult, Error> {
        let mut body = json!({"resource":resource,"limit":limit});
        if let Some(cursor) = cursor {
            body["cursor"] = cursor.into();
        }
        let mut v = self
            .call(
                "sharing.auditHistory",
                body,
                "AuditHistoryRequest",
                "AuditHistoryResult",
            )
            .await?;
        if v["ok"] == true {
            Ok(AuditResult::Listed(decode(take_field(&mut v, "page")?)?))
        } else {
            Ok(AuditResult::Denied)
        }
    }
    pub async fn execute(&self, command: Command) -> Result<MutationResult, Error> {
        self.execute_command(command, None).await
    }

    /// Apply a command only at the given sharing revision.
    pub async fn execute_if_unchanged(
        &self,
        command: Command,
        expected_sharing_revision: &str,
    ) -> Result<MutationResult, Error> {
        self.execute_command(command, Some(expected_sharing_revision))
            .await
    }

    async fn execute_command(
        &self,
        command: Command,
        revision: Option<&str>,
    ) -> Result<MutationResult, Error> {
        let issuing = matches!(command, Command::IssueInvitation { .. });
        let mut body = json!({"command":command});
        let (operation, schema) = if let Some(revision) = revision {
            body["expectedSharingRevision"] = revision.into();
            ("sharing.executeIfUnchanged", "ExecuteIfUnchangedRequest")
        } else {
            ("sharing.execute", "ExecuteRequest")
        };
        let mut v = self.call(operation, body, schema, "ExecuteResult").await?;
        match v["code"].as_str() {
            Some("APPLIED") => {
                let invitation = decode_optional(&mut v, "invitation")?;
                if issuing != invitation.is_some() {
                    return Err(Error::Protocol(
                        "invitation presence does not match command",
                    ));
                }
                Ok(MutationResult::Applied {
                    sharing_revision: string(&v, "sharingRevision")?,
                    invitation,
                })
            }
            Some("ALREADY_APPLIED") => Ok(MutationResult::AlreadyApplied {
                sharing_revision: string(&v, "sharingRevision")?,
            }),
            _ => Ok(MutationResult::Refused(decode(take_field(
                &mut v, "code",
            )?)?)),
        }
    }
    /// Privileged current-state inspection of why `subject` (default: the authenticated actor) is
    /// or is not allowed `action` on `resource`, optionally on one concrete `field`.
    ///
    /// Returns [`ExplainResult::Explained`] or [`ExplainResult::Refused`] for exactly the fixed
    /// bodies the server sends with HTTP 400, 404, 429 and 503. Every other response returns the
    /// usual [`Error`]. Never retried, whatever `max_attempts` is. The result is never a
    /// permission.
    pub async fn explain(
        &self,
        resource: &ResourceRef,
        action: &str,
        subject: Option<&ResourceRef>,
        field: Option<&str>,
    ) -> Result<ExplainResult, Error> {
        let mut body = json!({"resource": resource, "action": action});
        if let Some(subject) = subject {
            body["subject"] = serde_json::to_value(subject)
                .map_err(|_| Error::Configuration("subject serialization failed"))?;
        }
        if let Some(field) = field {
            body["field"] = field.into();
        }
        let mut v = self
            .call("sharing.explain", body, "ExplainRequest", "ExplainResult")
            .await?;
        if v["ok"] == true {
            Ok(ExplainResult::Explained(Box::new(decode(take_field(
                &mut v,
                "explanation",
            )?)?)))
        } else {
            Ok(ExplainResult::Refused(decode(take_field(&mut v, "code")?)?))
        }
    }
    pub async fn grant_role(
        &self,
        input: MutationInput,
        subject: ResourceRef,
        role: impl Into<String>,
        expires_at: Option<Timestamp>,
    ) -> Result<MutationResult, Error> {
        self.execute(Command::GrantRole {
            input,
            subject,
            role: role.into(),
            expires_at,
        })
        .await
    }
    pub async fn change_role(
        &self,
        input: MutationInput,
        subject: ResourceRef,
        role: impl Into<String>,
        expires_at: Option<ExpiryUpdate>,
    ) -> Result<MutationResult, Error> {
        self.execute(Command::ChangeRole {
            input,
            subject,
            role: role.into(),
            expires_at,
        })
        .await
    }
    pub async fn revoke_member(
        &self,
        input: MutationInput,
        subject: ResourceRef,
    ) -> Result<MutationResult, Error> {
        self.execute(Command::RevokeMember { input, subject }).await
    }
    pub async fn transfer_ownership(
        &self,
        input: MutationInput,
        to: ResourceRef,
        former_owner_role: Option<String>,
    ) -> Result<MutationResult, Error> {
        self.execute(Command::TransferOwnership {
            input,
            to,
            former_owner_role,
        })
        .await
    }
    pub async fn issue_invitation(
        &self,
        input: MutationInput,
        recipient: Recipient,
        role: impl Into<String>,
        expires_at: Timestamp,
        membership_expires_at: Option<Timestamp>,
    ) -> Result<IssueInvitationOutcome, Error> {
        match self
            .execute(Command::IssueInvitation {
                input,
                recipient,
                role: role.into(),
                expires_at,
                membership_expires_at,
            })
            .await?
        {
            MutationResult::Applied {
                sharing_revision,
                invitation: Some(invitation),
            } => Ok(IssueInvitationOutcome::Issued {
                sharing_revision,
                invitation,
            }),
            MutationResult::AlreadyApplied { sharing_revision } => {
                Ok(IssueInvitationOutcome::AlreadyApplied { sharing_revision })
            }
            MutationResult::Refused(code) => Ok(IssueInvitationOutcome::Refused(code)),
            _ => Err(Error::Protocol("missing invitation")),
        }
    }
    pub async fn accept_invitation(
        &self,
        input: MutationInput,
        token: impl Into<String>,
    ) -> Result<MutationResult, Error> {
        self.execute(Command::AcceptInvitation {
            input,
            token: token.into(),
        })
        .await
    }
    pub async fn revoke_invitation(
        &self,
        input: MutationInput,
        invitation_id: impl Into<String>,
    ) -> Result<MutationResult, Error> {
        self.execute(Command::RevokeInvitation {
            input,
            invitation_id: invitation_id.into(),
        })
        .await
    }
}
fn inspection_failure(status: u16) -> Option<(&'static str, &'static str)> {
    match status {
        400 => Some(("ExplainInvalidRequest", "INVALID_REQUEST")),
        404 => Some(("ExplainNotFoundOrDenied", "NOT_FOUND_OR_DENIED")),
        429 => Some(("ExplainRateLimited", "RATE_LIMITED")),
        503 => Some(("ExplainUnavailable", "INSPECTION_UNAVAILABLE")),
        _ => None,
    }
}
fn decode<T: DeserializeOwned>(value: Value) -> Result<T, Error> {
    serde_json::from_value(value).map_err(|_| Error::Protocol("response type mismatch"))
}
/// Moves a required field out of a validated response. `get_mut`, unlike mutable indexing, never
/// inserts `null` for an absent key.
fn take_field(value: &mut Value, key: &str) -> Result<Value, Error> {
    value
        .get_mut(key)
        .map(Value::take)
        .ok_or(Error::Protocol("response type mismatch"))
}
/// Moves out and decodes an optional field: `None` only when the key is absent.
fn decode_optional<T: DeserializeOwned>(value: &mut Value, key: &str) -> Result<Option<T>, Error> {
    value.get_mut(key).map(Value::take).map(decode).transpose()
}
fn string(value: &Value, key: &str) -> Result<String, Error> {
    value[key]
        .as_str()
        .map(str::to_owned)
        .ok_or(Error::Protocol("missing required string"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MISMATCH: &str = "response type mismatch";

    #[test]
    fn take_field_moves_a_present_field_without_copying() {
        let mut value = json!({"page": {"events": ["a", "b"]}, "ok": true});
        let events = value["page"]["events"].as_array().unwrap().as_ptr();
        let page = take_field(&mut value, "page").unwrap();
        assert_eq!(page, json!({"events": ["a", "b"]}));
        assert_eq!(page["events"].as_array().unwrap().as_ptr(), events);
        assert_eq!(value, json!({"page": null, "ok": true}));
    }

    #[test]
    fn take_field_reports_an_absent_field_and_leaves_the_value_unchanged() {
        for original in [
            json!({"ok": true}),
            json!({}),
            json!([1]),
            json!("text"),
            json!(null),
        ] {
            let mut value = original.clone();
            assert!(matches!(
                take_field(&mut value, "page"),
                Err(Error::Protocol(MISMATCH))
            ));
            assert_eq!(value, original);
        }
    }

    #[test]
    fn optional_issues_are_empty_only_when_absent() {
        let issues = |mut error: Value| {
            decode_optional::<Vec<Issue>>(&mut error, "issues").map(Option::unwrap_or_default)
        };
        assert!(issues(json!({"code": "INTERNAL"})).unwrap().is_empty());
        assert!(issues(json!({"issues": []})).unwrap().is_empty());
        let present = issues(json!({"issues": [{"path": "p", "message": "m"}]})).unwrap();
        assert_eq!(present.len(), 1);
        assert_eq!(
            (present[0].path.as_str(), present[0].message.as_str()),
            ("p", "m")
        );
        for malformed in [json!(null), json!({}), json!([{"path": "p"}])] {
            assert!(matches!(
                issues(json!({ "issues": malformed })),
                Err(Error::Protocol(MISMATCH))
            ));
        }
    }

    #[test]
    fn optional_invitation_is_none_only_when_absent() {
        let mut absent = json!({"code": "APPLIED"});
        assert!(
            decode_optional::<IssuedInvitation>(&mut absent, "invitation")
                .unwrap()
                .is_none()
        );
        assert_eq!(absent, json!({"code": "APPLIED"}));
        let mut present = json!({"invitation": {"id": "i", "token": "t"}});
        let invitation = decode_optional::<IssuedInvitation>(&mut present, "invitation")
            .unwrap()
            .unwrap();
        assert_eq!(
            (invitation.id.as_str(), invitation.token.as_str()),
            ("i", "t")
        );
        for malformed in [json!(null), json!("i"), json!({"id": "i"})] {
            assert!(matches!(
                decode_optional::<IssuedInvitation>(
                    &mut json!({ "invitation": malformed }),
                    "invitation"
                ),
                Err(Error::Protocol(MISMATCH))
            ));
        }
    }
}
