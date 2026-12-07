#![doc = include_str!("../README.md")]
mod client;
mod error;
mod types;
mod validation;
pub use client::{Client, ClientBuilder};
pub use error::{Error, Issue};
/// The `reqwest` version this crate is built against, for configuring a shared HTTP client
/// passed to [`ClientBuilder::http_client`].
pub use reqwest;
pub use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
pub use types::*;

mod delegated;
pub use delegated::*;

pub mod decisions;
pub use decisions::{
    BatchCheck, BatchItem, BatchOutcome, CheckRequest, DECISION_MEDIA_TYPE, DecisionClient,
    DecisionClientBuilder, DecisionCode, DecisionErrorCode, DecisionOutcome, DecisionPolicy,
    InputError, NoDecision, Refused, RemoteDecision, UnavailableCause,
};
