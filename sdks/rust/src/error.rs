use crate::WireErrorCode;
use serde::{Deserialize, Serialize};
use std::fmt;
#[derive(Clone, Serialize, Deserialize)]
pub struct Issue {
    pub path: String,
    pub message: String,
}
#[non_exhaustive]
pub enum Error {
    Configuration(&'static str),
    Protocol(&'static str),
    Transport(reqwest::Error),
    AuditUnavailable {
        status: u16,
        message: String,
    },
    Http {
        status: u16,
        code: WireErrorCode,
        message: String,
        issues: Vec<Issue>,
    },
    /// `sharing.listAccessible` could not read one consistent page (HTTP 503
    /// `ACCESS_LISTING_UNAVAILABLE`). `reason` is the server's allowlisted cause; no page, partial
    /// page or weaker page was returned.
    AccessListingUnavailable {
        status: u16,
        reason: String,
        message: String,
    },
    /// The tenant's hierarchy state cannot be used (HTTP 503 `HIERARCHY_UNAVAILABLE`). Any sharing
    /// operation may return it. `reason` is the server's allowlisted cause; nothing was decided,
    /// listed or applied. A mutation's ordinary domain refusal is `MutationResult::Refused` instead.
    HierarchyUnavailable {
        status: u16,
        reason: String,
        message: String,
    },
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Configuration(message) => write!(f, "rolebook: configuration: {message}"),
            Self::Protocol(message) => write!(f, "rolebook: invalid response: {message}"),
            Self::Transport(_) => {
                f.write_str("rolebook: transport failed; mutation outcome may be unknown")
            }
            Self::AuditUnavailable { status, .. } => {
                write!(f, "rolebook: HTTP {status} (AUDIT_UNAVAILABLE)")
            }
            Self::Http { status, code, .. } => {
                write!(f, "rolebook: HTTP {status} ({})", code.as_str())
            }
            Self::AccessListingUnavailable { status, reason, .. } => {
                write!(
                    f,
                    "rolebook: HTTP {status} (ACCESS_LISTING_UNAVAILABLE: {reason})"
                )
            }
            Self::HierarchyUnavailable { status, reason, .. } => {
                write!(
                    f,
                    "rolebook: HTTP {status} (HIERARCHY_UNAVAILABLE: {reason})"
                )
            }
        }
    }
}
impl fmt::Debug for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}
impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Transport(e) => Some(e),
            _ => None,
        }
    }
}
