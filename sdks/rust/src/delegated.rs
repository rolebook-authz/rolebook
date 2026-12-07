use crate::ResourceRef;
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum Profile {
    #[serde(rename = "check")]
    Check,
    #[serde(rename = "protected.update")]
    ProtectedUpdate,
    #[serde(rename = "managed.update")]
    ManagedUpdate,
    #[serde(rename = "managed.updates")]
    ManagedUpdates,
    #[serde(rename = "managed.delete")]
    ManagedDelete,
    #[serde(rename = "managed.move")]
    ManagedMove,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum AnchorScope {
    #[serde(rename = "self")]
    SelfOnly,
    #[serde(rename = "descendants")]
    Descendants,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum GrantMode {
    #[serde(rename = "check")]
    Check,
    #[serde(rename = "write")]
    Write,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum WitnessVersion {
    #[serde(rename = "rolebook/delegation-witness/v1")]
    RolebookDelegationWitnessV1,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum GrantStatus {
    #[serde(rename = "active")]
    Active,
    #[serde(rename = "scheduled")]
    Scheduled,
    #[serde(rename = "expired")]
    Expired,
    #[serde(rename = "revoked")]
    Revoked,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum GrantRole {
    #[serde(rename = "representedSubject")]
    RepresentedSubject,
    #[serde(rename = "issuer")]
    Issuer,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum Allowed {
    #[serde(rename = "ALLOWED")]
    Allowed,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum CheckFailure {
    #[serde(rename = "REFUSED")]
    Refused,
    #[serde(rename = "UNAVAILABLE")]
    Unavailable,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum GrantSuccess {
    #[serde(rename = "APPLIED")]
    Applied,
    #[serde(rename = "ALREADY_APPLIED")]
    AlreadyApplied,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum GrantFailure {
    #[serde(rename = "REFUSED")]
    Refused,
    #[serde(rename = "UNAVAILABLE")]
    Unavailable,
    #[serde(rename = "INVALID_REQUEST")]
    InvalidRequest,
    #[serde(rename = "CONFLICT")]
    Conflict,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum ReceiptStatus {
    #[serde(rename = "receipt")]
    Receipt,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum OtherOutcome {
    #[serde(rename = "void")]
    Void,
    #[serde(rename = "conflict")]
    Conflict,
    #[serde(rename = "unknown")]
    Unknown,
    #[serde(rename = "unavailable")]
    Unavailable,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantSelector {
    pub grant_id: String,
    pub represented_subject: ResourceRef,
    pub audience: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantFields {
    pub resource_wide: bool,
    #[serde(default)]
    pub exact: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantOperation {
    pub profile: Profile,
    pub permission: String,
    pub fields: GrantFields,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantAnchor {
    pub resource: ResourceRef,
    pub incarnation_id: String,
    pub applies_to: AnchorScope,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantBounds {
    pub operations: Vec<GrantOperation>,
    pub modes: Vec<GrantMode>,
    pub anchors: Vec<GrantAnchor>,
    pub not_before: i64,
    pub expires_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantChainEntry {
    pub id: String,
    pub incarnation: String,
    pub revision: i64,
    pub expires_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantWitness {
    pub schema: WitnessVersion,
    pub chain: Vec<GrantChainEntry>,
    pub chain_expires_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantSummary {
    pub id: String,
    pub represented_subject: ResourceRef,
    pub issuer: ResourceRef,
    pub delegate: ResourceRef,
    pub revision: i64,
    pub expires_at: i64,
    pub status: GrantStatus,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedCheckRequest {
    pub dispatch: GrantSelector,
    pub permission: String,
    pub resource: ResourceRef,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedIssueRootRequest {
    pub delegate: ResourceRef,
    pub audience: String,
    pub bounds: GrantBounds,
    pub max_onward_hops: i64,
    pub idempotency_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedIssueChildRequest {
    pub parent_grant_id: String,
    pub delegate: ResourceRef,
    pub bounds: GrantBounds,
    pub idempotency_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedNarrowRequest {
    pub grant_id: String,
    pub expected_revision: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<GrantBounds>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_onward_hops: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedRevokeRequest {
    pub grant_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedListGrantsRequest {
    pub role: GrantRole,
    pub limit: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_revoked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_expired: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedResolveOutcomeRequest {
    pub attempt_handle: String,
    pub intent: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedAllowed {
    pub code: Allowed,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub witness: Option<GrantWitness>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedDenied {
    pub code: CheckFailure,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantApplied {
    pub ok: bool,
    pub code: GrantSuccess,
    pub grant_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantRejected {
    pub ok: bool,
    pub code: GrantFailure,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantPage {
    pub ok: bool,
    pub grants: Vec<GrantSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptReceipt {
    pub status: ReceiptStatus,
    pub receipt: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptOutcome {
    pub status: OtherOutcome,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DelegatedCheckResult {
    DelegatedAllowed(DelegatedAllowed),
    DelegatedDenied(DelegatedDenied),
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum GrantWriteResult {
    GrantApplied(GrantApplied),
    GrantRejected(GrantRejected),
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum GrantListResult {
    GrantPage(GrantPage),
    GrantRejected(GrantRejected),
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AttemptResult {
    AttemptReceipt(AttemptReceipt),
    AttemptOutcome(AttemptOutcome),
}
