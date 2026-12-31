use crate::Error;
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResourceRef {
    pub r#type: String,
    pub id: String,
}
impl ResourceRef {
    pub fn new(resource_type: impl Into<String>, id: impl Into<String>) -> Self {
        Self {
            r#type: resource_type.into(),
            id: id.into(),
        }
    }
}

/// Validated timestamp, normalized to UTC milliseconds before sending.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(transparent)]
pub struct Timestamp(String);
impl Timestamp {
    pub fn parse(value: &str) -> Result<Self, Error> {
        let value = DateTime::parse_from_rfc3339(value)
            .map_err(|_| Error::Configuration("invalid RFC 3339 timestamp"))?;
        let normalized = value
            .with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        if !crate::validation::valid_date(&normalized) {
            return Err(Error::Configuration("timestamp outside wire date range"));
        }
        Ok(Self(normalized))
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
    pub fn as_utc(&self) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(&self.0)
            .expect("validated timestamp")
            .with_timezone(&Utc)
    }
    pub fn from_datetime(value: DateTime<Utc>) -> Result<Self, Error> {
        Self::parse(&value.to_rfc3339())
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum ExpiryUpdate {
    Clear,
    Set(Timestamp),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Recipient {
    Subject { subject: ResourceRef },
    Email { email: String },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationInput {
    pub resource: ResourceRef,
    pub idempotency_key: String,
}

#[derive(Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    /// Remove the authenticated actor's own direct membership.
    Leave {
        #[serde(flatten)]
        input: MutationInput,
    },
    GrantRole {
        #[serde(flatten)]
        input: MutationInput,
        subject: ResourceRef,
        role: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        expires_at: Option<Timestamp>,
    },
    ChangeRole {
        #[serde(flatten)]
        input: MutationInput,
        subject: ResourceRef,
        role: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        expires_at: Option<ExpiryUpdate>,
    },
    RevokeMember {
        #[serde(flatten)]
        input: MutationInput,
        subject: ResourceRef,
    },
    TransferOwnership {
        #[serde(flatten)]
        input: MutationInput,
        to: ResourceRef,
        #[serde(skip_serializing_if = "Option::is_none")]
        former_owner_role: Option<String>,
    },
    IssueInvitation {
        #[serde(flatten)]
        input: MutationInput,
        recipient: Recipient,
        role: String,
        expires_at: Timestamp,
        #[serde(skip_serializing_if = "Option::is_none")]
        membership_expires_at: Option<Timestamp>,
    },
    AcceptInvitation {
        #[serde(flatten)]
        input: MutationInput,
        token: String,
    },
    RevokeInvitation {
        #[serde(flatten)]
        input: MutationInput,
        invitation_id: String,
    },
}
// Commands and invitation results intentionally have no derived Debug: they may contain secrets.

#[derive(Debug, Serialize, Deserialize)]
pub struct FieldDecision {
    pub allowed: bool,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourcePermissions {
    pub resource: ResourceRef,
    pub sharing_revision: String,
    pub allowed: BTreeMap<String, bool>,
    pub decisions: BTreeMap<String, FieldDecision>,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ownership {
    pub subject: ResourceRef,
    pub created_at: Timestamp,
    pub created_by: ResourceRef,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub subject: ResourceRef,
    pub role: String,
    pub created_at: Timestamp,
    pub created_by: ResourceRef,
    pub expires_at: Option<Timestamp>,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingInvitation {
    pub id: String,
    pub recipient: Recipient,
    pub role: String,
    pub expires_at: Timestamp,
    pub membership_expires_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub created_by: ResourceRef,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessDescription {
    pub resource: ResourceRef,
    pub sharing_revision: String,
    pub owner: Ownership,
    pub members: Vec<Member>,
    pub invitations: Option<Vec<PendingInvitation>>,
}

/// Deserialize the wire's true-only flag: absent reads as `None` (via `default`), a present
/// value must be the literal `true` — `false` and `null` are not valid wire values, matching
/// the closed response schema (`const: true`) even for direct serde use of these types.
fn de_true_only<'de, D>(deserializer: D) -> Result<Option<bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    if bool::deserialize(deserializer)? {
        Ok(Some(true))
    } else {
        Err(<D::Error as serde::de::Error>::custom(
            "roleUnavailable is present only as true",
        ))
    }
}

/// Serialize the wire's true-only flag: `Some(true)` writes `true`; `None` is skipped by
/// `skip_serializing_if` before this runs. A constructed `Some(false)` has no valid wire
/// form, so serialization fails rather than masking the invalid value as `false` or absent.
fn ser_true_only<S>(value: &Option<bool>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    match value {
        Some(true) => serializer.serialize_bool(true),
        Some(false) => Err(<S::Error as serde::ser::Error>::custom(
            "roleUnavailable is present only as true",
        )),
        None => serializer.serialize_none(),
    }
}

/// One direct member of `describe_access_details`; `role_unavailable` is set only as `Some(true)`.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailedMember {
    pub subject: ResourceRef,
    pub role: String,
    #[serde(
        default,
        deserialize_with = "de_true_only",
        serialize_with = "ser_true_only",
        skip_serializing_if = "Option::is_none"
    )]
    pub role_unavailable: Option<bool>,
    pub created_at: Timestamp,
    pub created_by: ResourceRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<Timestamp>,
}
/// One pending invitation of `describe_access_details`.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailedPendingInvitation {
    pub id: String,
    pub recipient: Recipient,
    pub role: String,
    #[serde(
        default,
        deserialize_with = "de_true_only",
        serialize_with = "ser_true_only",
        skip_serializing_if = "Option::is_none"
    )]
    pub role_unavailable: Option<bool>,
    pub expires_at: Timestamp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_expires_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub created_by: ResourceRef,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailedAccessDescription {
    pub resource: ResourceRef,
    pub sharing_revision: String,
    pub owner: Ownership,
    pub members: Vec<DetailedMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invitations: Option<Vec<DetailedPendingInvitation>>,
}
/// One live ancestor membership that applies to the resource.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InheritedMember {
    pub from: ResourceRef,
    pub depth: u32,
    pub subject: ResourceRef,
    pub role: String,
    #[serde(
        default,
        deserialize_with = "de_true_only",
        serialize_with = "ser_true_only",
        skip_serializing_if = "Option::is_none"
    )]
    pub role_unavailable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<Timestamp>,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessDetails {
    pub direct: DetailedAccessDescription,
    pub inherited: Vec<InheritedMember>,
}
#[derive(Debug, Serialize, Deserialize)]
pub struct AccessibleResource {
    pub resource: ResourceRef,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessiblePage {
    pub resources: Vec<AccessibleResource>,
    pub next_cursor: Option<String>,
    pub exhausted: bool,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEvent {
    pub id: String,
    pub tenant_id: String,
    pub resource_type: String,
    pub resource_id: String,
    pub actor: ResourceRef,
    pub action: String,
    pub subject: Option<ResourceRef>,
    pub invitation_id: Option<String>,
    pub from_tenant_id: Option<String>,
    pub to_tenant_id: Option<String>,
    pub occurred_at: Timestamp,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditPage {
    pub resource: ResourceRef,
    pub events: Vec<AuditEvent>,
    pub next_cursor: Option<String>,
    pub exhausted: bool,
}

impl<'de> Deserialize<'de> for Timestamp {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        if !crate::validation::valid_date(&raw) {
            return Err(serde::de::Error::custom("invalid wire timestamp"));
        }
        Self::parse(&raw).map_err(serde::de::Error::custom)
    }
}
impl std::fmt::Display for Timestamp {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::fmt::Debug for Command {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Command { fields: <redacted> }")
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub struct IssuedInvitation {
    pub id: String,
    pub token: String,
}
impl std::fmt::Debug for IssuedInvitation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("IssuedInvitation { token: <redacted> }")
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Allowed,
    Denied(DenialCode),
}
impl Decision {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allowed)
    }
}
#[derive(Debug)]
pub enum PermissionsResult {
    Evaluated(ResourcePermissions),
    Denied,
}
#[derive(Debug)]
pub enum AccessResult {
    Described(Box<AccessDescription>),
    Denied,
}
#[derive(Debug)]
pub enum AccessDetailsResult {
    Described(Box<AccessDetails>),
    Denied,
}
#[derive(Debug)]
pub enum AuditResult {
    Listed(AuditPage),
    Denied,
}
#[derive(Debug)]
pub enum MutationResult {
    Applied {
        sharing_revision: String,
        invitation: Option<IssuedInvitation>,
    },
    AlreadyApplied {
        sharing_revision: String,
    },
    Refused(MutationFailureCode),
}
impl MutationResult {
    pub fn is_ok(&self) -> bool {
        !matches!(self, Self::Refused(_))
    }
    pub fn code(&self) -> &str {
        match self {
            Self::Applied { .. } => "APPLIED",
            Self::AlreadyApplied { .. } => "ALREADY_APPLIED",
            Self::Refused(c) => c.as_str(),
        }
    }
}
#[derive(Debug)]
pub enum IssueInvitationOutcome {
    Issued {
        sharing_revision: String,
        invitation: IssuedInvitation,
    },
    AlreadyApplied {
        sharing_revision: String,
    },
    Refused(MutationFailureCode),
}
impl IssueInvitationOutcome {
    pub fn is_ok(&self) -> bool {
        !matches!(self, Self::Refused(_))
    }
}
impl Serialize for Decision {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        serde_json::json!({"allowed":self.is_allowed(),"code":match self {Self::Allowed=>"ALLOWED",Self::Denied(code)=>code.as_str()}}).serialize(s)
    }
}
impl Serialize for MutationResult {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let value = match self {
            Self::Applied {
                sharing_revision,
                invitation,
            } => {
                let mut v = serde_json::json!({"ok":true,"code":"APPLIED","sharingRevision":sharing_revision});
                if let Some(invitation) = invitation {
                    v["invitation"] =
                        serde_json::to_value(invitation).map_err(serde::ser::Error::custom)?;
                }
                v
            }
            Self::AlreadyApplied { sharing_revision } => {
                serde_json::json!({"ok":true,"code":"ALREADY_APPLIED","sharingRevision":sharing_revision})
            }
            Self::Refused(code) => serde_json::json!({"ok":false,"code":code.as_str()}),
        };
        value.serialize(s)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum InspectionFailureCode {
    #[serde(rename = "INVALID_REQUEST")]
    InvalidRequest,
    #[serde(rename = "NOT_FOUND_OR_DENIED")]
    NotFoundOrDenied,
    #[serde(rename = "RATE_LIMITED")]
    RateLimited,
    #[serde(rename = "INSPECTION_UNAVAILABLE")]
    InspectionUnavailable,
}
impl InspectionFailureCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::InvalidRequest => "INVALID_REQUEST",
            Self::NotFoundOrDenied => "NOT_FOUND_OR_DENIED",
            Self::RateLimited => "RATE_LIMITED",
            Self::InspectionUnavailable => "INSPECTION_UNAVAILABLE",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum InspectionDecisionCode {
    #[serde(rename = "ALLOWED")]
    Allowed,
    #[serde(rename = "EXPLICIT_DENY")]
    ExplicitDeny,
    #[serde(rename = "NOT_GRANTED")]
    NotGranted,
}
impl InspectionDecisionCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Allowed => "ALLOWED",
            Self::ExplicitDeny => "EXPLICIT_DENY",
            Self::NotGranted => "NOT_GRANTED",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleEffect {
    Allow,
    Deny,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceOutcome {
    Matched,
    NotMatched,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InspectionConditionResult {
    True,
    False,
    Unknown,
}
impl Serialize for InspectionConditionResult {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::True => serializer.serialize_bool(true),
            Self::False => serializer.serialize_bool(false),
            Self::Unknown => serializer.serialize_str("unknown"),
        }
    }
}
impl<'de> Deserialize<'de> for InspectionConditionResult {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ConditionResultVisitor;
        impl serde::de::Visitor<'_> for ConditionResultVisitor {
            type Value = InspectionConditionResult;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("true, false, or \"unknown\"")
            }
            fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<Self::Value, E> {
                Ok(if v {
                    InspectionConditionResult::True
                } else {
                    InspectionConditionResult::False
                })
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
                if v == "unknown" {
                    Ok(InspectionConditionResult::Unknown)
                } else {
                    Err(E::custom("invalid condition result"))
                }
            }
        }
        deserializer.deserialize_any(ConditionResultVisitor)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum InspectionConditionNode {
    Leaf {
        path: String,
        operator: String,
        fact: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        operand_fact: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        operand_evaluated: Option<bool>,
        result: InspectionConditionResult,
        reason_code: String,
    },
    Logical {
        path: String,
        operator: String,
        result: InspectionConditionResult,
        children: Vec<InspectionConditionNode>,
        skipped_children: u64,
        children_truncated: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum InspectionRuleCondition {
    Absent,
    NotEvaluated {
        reason_code: String,
    },
    Evaluated {
        result: InspectionConditionResult,
        #[serde(skip_serializing_if = "Option::is_none")]
        tree: Option<Box<InspectionConditionNode>>,
        truncated: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectionTraceDetails {
    pub rule_id: String,
    pub reason_code: String,
    pub condition: InspectionRuleCondition,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectionTraceEntry {
    pub outcome: TraceOutcome,
    pub effect: RuleEffect,
    pub role: String,
    pub permission: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<ResourceRef>,
    pub details: InspectionTraceDetails,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchedRule {
    pub effect: RuleEffect,
    pub role: String,
    pub permission: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<ResourceRef>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectionDecision {
    pub allowed: bool,
    pub code: InspectionDecisionCode,
    pub permission: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched: Option<MatchedRule>,
    pub trace: Vec<InspectionTraceEntry>,
    pub trace_truncated: bool,
    pub condition_trace_truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectionCapture {
    pub consistency: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectionEnvelope {
    pub schema: String,
    pub version: u32,
    pub inspection_id: String,
    pub mode: String,
    pub evaluated_at: u64,
    pub resource: ResourceRef,
    pub target: ResourceRef,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    pub sharing_revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy_version: Option<String>,
    pub policy_digest: String,
    pub redaction_version: u32,
    pub capture: InspectionCapture,
    pub decision: InspectionDecision,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExplainResult {
    Explained(Box<InspectionEnvelope>),
    Refused(InspectionFailureCode),
}
impl ExplainResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Explained(_))
    }
    pub fn code(&self) -> &'static str {
        match self {
            Self::Explained(_) => "EXPLAINED",
            Self::Refused(code) => code.as_str(),
        }
    }
}
impl Serialize for ExplainResult {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let value = match self {
            Self::Explained(explanation) => {
                let envelope =
                    serde_json::to_value(explanation).map_err(serde::ser::Error::custom)?;
                serde_json::json!({"ok": true, "code": "EXPLAINED", "explanation": envelope})
            }
            Self::Refused(code) => serde_json::json!({"ok": false, "code": code.as_str()}),
        };
        value.serialize(serializer)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum DenialCode {
    #[serde(rename = "NOT_FOUND_OR_DENIED")]
    NotFoundOrDenied,
    #[serde(rename = "FORBIDDEN")]
    Forbidden,
}
impl DenialCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::NotFoundOrDenied => "NOT_FOUND_OR_DENIED",
            Self::Forbidden => "FORBIDDEN",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum MutationFailureCode {
    #[serde(rename = "NOT_FOUND_OR_DENIED")]
    NotFoundOrDenied,
    #[serde(rename = "FORBIDDEN")]
    Forbidden,
    #[serde(rename = "NOT_TENANT_MEMBER")]
    NotTenantMember,
    #[serde(rename = "ROLE_NOT_ALLOWED")]
    RoleNotAllowed,
    #[serde(rename = "SELF_PROMOTION")]
    SelfPromotion,
    #[serde(rename = "OWNER_TRANSFER_REQUIRED")]
    OwnerTransferRequired,
    #[serde(rename = "GROUP_CANNOT_OWN")]
    GroupCannotOwn,
    #[serde(rename = "MEMBER_ALREADY_EXISTS")]
    MemberAlreadyExists,
    #[serde(rename = "INVITATION_EXPIRED")]
    InvitationExpired,
    #[serde(rename = "INVITATION_RECIPIENT_INVALID")]
    InvitationRecipientInvalid,
    #[serde(rename = "INVITATION_UNAVAILABLE")]
    InvitationUnavailable,
    #[serde(rename = "INVITATION_RECIPIENT_MISMATCH")]
    InvitationRecipientMismatch,
    #[serde(rename = "MEMBERSHIP_EXPIRY_INVALID")]
    MembershipExpiryInvalid,
    #[serde(rename = "CONFLICT")]
    Conflict,
    /// A conditional command's expected sharing revision is no longer current; nothing changed.
    #[serde(rename = "SHARING_REVISION_CHANGED")]
    SharingRevisionChanged,
    /// A versioned instance's policy generation changed while the command ran; nothing changed.
    #[serde(rename = "POLICY_GENERATION_CHANGED")]
    PolicyGenerationChanged,
    /// A versioned instance's tenant custom roles changed while the command ran; nothing changed.
    #[serde(rename = "TENANT_ROLES_CHANGED")]
    TenantRolesChanged,
    /// A versioned instance could not load the policy to decide under; nothing changed.
    #[serde(rename = "POLICY_UNAVAILABLE")]
    PolicyUnavailable,
    #[serde(rename = "GOVERNANCE_REQUIRED")]
    GovernanceRequired,
    /// The tenant's hierarchy refused this mutation as an ordinary domain result (HTTP 200). It is
    /// distinct from `Error::HierarchyUnavailable`, the thrown HTTP 503.
    #[serde(rename = "HIERARCHY_UNAVAILABLE")]
    HierarchyUnavailable,
    #[serde(rename = "DELEGATION_UNAVAILABLE")]
    DelegationUnavailable,
    #[serde(rename = "INHERITED_SCOPE_UNSUPPORTED")]
    InheritedScopeUnsupported,
}
impl MutationFailureCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::NotFoundOrDenied => "NOT_FOUND_OR_DENIED",
            Self::Forbidden => "FORBIDDEN",
            Self::NotTenantMember => "NOT_TENANT_MEMBER",
            Self::RoleNotAllowed => "ROLE_NOT_ALLOWED",
            Self::SelfPromotion => "SELF_PROMOTION",
            Self::OwnerTransferRequired => "OWNER_TRANSFER_REQUIRED",
            Self::GroupCannotOwn => "GROUP_CANNOT_OWN",
            Self::MemberAlreadyExists => "MEMBER_ALREADY_EXISTS",
            Self::InvitationExpired => "INVITATION_EXPIRED",
            Self::InvitationRecipientInvalid => "INVITATION_RECIPIENT_INVALID",
            Self::InvitationUnavailable => "INVITATION_UNAVAILABLE",
            Self::InvitationRecipientMismatch => "INVITATION_RECIPIENT_MISMATCH",
            Self::MembershipExpiryInvalid => "MEMBERSHIP_EXPIRY_INVALID",
            Self::Conflict => "CONFLICT",
            Self::SharingRevisionChanged => "SHARING_REVISION_CHANGED",
            Self::PolicyGenerationChanged => "POLICY_GENERATION_CHANGED",
            Self::TenantRolesChanged => "TENANT_ROLES_CHANGED",
            Self::PolicyUnavailable => "POLICY_UNAVAILABLE",
            Self::GovernanceRequired => "GOVERNANCE_REQUIRED",
            Self::HierarchyUnavailable => "HIERARCHY_UNAVAILABLE",
            Self::DelegationUnavailable => "DELEGATION_UNAVAILABLE",
            Self::InheritedScopeUnsupported => "INHERITED_SCOPE_UNSUPPORTED",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum WireErrorCode {
    #[serde(rename = "INVALID_REQUEST")]
    InvalidRequest,
    #[serde(rename = "INVALID_CURSOR")]
    InvalidCursor,
    #[serde(rename = "INVALID_LIMIT")]
    InvalidLimit,
    #[serde(rename = "UNKNOWN_RESOURCE_TYPE")]
    UnknownResourceType,
    #[serde(rename = "UNKNOWN_ACTION")]
    UnknownAction,
    #[serde(rename = "TOO_MANY_ASSIGNMENTS")]
    TooManyAssignments,
    #[serde(rename = "UNAUTHENTICATED")]
    Unauthenticated,
    #[serde(rename = "CSRF")]
    Csrf,
    #[serde(rename = "UNKNOWN_OPERATION")]
    UnknownOperation,
    #[serde(rename = "METHOD_NOT_ALLOWED")]
    MethodNotAllowed,
    #[serde(rename = "PAYLOAD_TOO_LARGE")]
    PayloadTooLarge,
    #[serde(rename = "UNSUPPORTED_MEDIA_TYPE")]
    UnsupportedMediaType,
    #[serde(rename = "ACCESS_LISTING_UNAVAILABLE")]
    AccessListingUnavailable,
    #[serde(rename = "HIERARCHY_UNAVAILABLE")]
    HierarchyUnavailable,
    /// HTTP 503: the active policy or the tenant's custom roles could not be loaded. No reason.
    #[serde(rename = "POLICY_UNAVAILABLE")]
    PolicyUnavailable,
    #[serde(rename = "AUDIT_UNAVAILABLE")]
    AuditUnavailable,
    #[serde(rename = "INTERNAL")]
    Internal,
    #[serde(rename = "UNEXPECTED_RESPONSE")]
    UnexpectedResponse,
}
impl WireErrorCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::InvalidRequest => "INVALID_REQUEST",
            Self::InvalidCursor => "INVALID_CURSOR",
            Self::InvalidLimit => "INVALID_LIMIT",
            Self::UnknownResourceType => "UNKNOWN_RESOURCE_TYPE",
            Self::UnknownAction => "UNKNOWN_ACTION",
            Self::TooManyAssignments => "TOO_MANY_ASSIGNMENTS",
            Self::Unauthenticated => "UNAUTHENTICATED",
            Self::Csrf => "CSRF",
            Self::UnknownOperation => "UNKNOWN_OPERATION",
            Self::MethodNotAllowed => "METHOD_NOT_ALLOWED",
            Self::PayloadTooLarge => "PAYLOAD_TOO_LARGE",
            Self::UnsupportedMediaType => "UNSUPPORTED_MEDIA_TYPE",
            Self::AccessListingUnavailable => "ACCESS_LISTING_UNAVAILABLE",
            Self::HierarchyUnavailable => "HIERARCHY_UNAVAILABLE",
            Self::PolicyUnavailable => "POLICY_UNAVAILABLE",
            Self::AuditUnavailable => "AUDIT_UNAVAILABLE",
            Self::Internal => "INTERNAL",
            Self::UnexpectedResponse => "UNEXPECTED_RESPONSE",
        }
    }
}
