//! Run with `cargo run --example sharing -- check|grant|invite|accept`.
use rolebook::*;
use std::{env, io::Read, process::ExitCode};
fn required(name: &str) -> Result<String, Box<dyn std::error::Error>> {
    env::var(name)
        .ok()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Set {name}").into())
}
async fn run() -> Result<bool, Box<dyn std::error::Error>> {
    let op = env::args()
        .nth(1)
        .ok_or("usage: sharing check|grant|invite|accept")?;
    let mut headers = HeaderMap::new();
    let mut credential = HeaderValue::from_str(&format!("Bearer {}", required("ROLEBOOK_TOKEN")?))
        .map_err(|_| "invalid credential header")?;
    credential.set_sensitive(true);
    headers.insert("authorization", credential);
    let client = Client::builder(required("ROLEBOOK_BASE_URL")?)
        .headers(headers)
        .max_attempts(3)
        .build()?;
    let resource = ResourceRef::new(
        env::var("ROLEBOOK_RESOURCE_TYPE").unwrap_or_else(|_| "project".into()),
        required("ROLEBOOK_RESOURCE_ID")?,
    );
    if op == "check" {
        let result = client
            .authorize(
                &resource,
                &env::var("ROLEBOOK_ACTION").unwrap_or_else(|_| "read".into()),
            )
            .await?;
        println!("{}", serde_json::to_string(&result)?);
        return Ok(result.is_allowed());
    }
    let input = MutationInput {
        resource,
        idempotency_key: required("ROLEBOOK_IDEMPOTENCY_KEY")?,
    };
    let role = env::var("ROLEBOOK_ROLE").unwrap_or_else(|_| "viewer".into());
    let command = match op.as_str() {
        "grant" => Command::GrantRole {
            input,
            subject: ResourceRef::new("user", required("ROLEBOOK_SUBJECT_ID")?),
            role,
            expires_at: None,
        },
        "invite" => Command::IssueInvitation {
            input,
            recipient: Recipient::Subject {
                subject: ResourceRef::new("user", required("ROLEBOOK_SUBJECT_ID")?),
            },
            role,
            expires_at: Timestamp::parse(&required("ROLEBOOK_INVITATION_EXPIRES_AT")?)?,
            membership_expires_at: None,
        },
        "accept" => {
            let file = std::fs::File::open(required("ROLEBOOK_INVITATION_FILE")?)?;
            let mut raw = Vec::new();
            file.take(1024 * 1024 + 1).read_to_end(&mut raw)?;
            if raw.len() > 1024 * 1024 {
                return Err("invitation file too large".into());
            }
            let saved: serde_json::Value =
                serde_json::from_slice(&raw).map_err(|_| "invalid invitation JSON")?;
            let token = saved["invitation"]["token"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("No invitation token: ALREADY_APPLIED cannot recover it")?;
            Command::AcceptInvitation {
                input,
                token: token.into(),
            }
        }
        _ => return Err("usage: sharing check|grant|invite|accept".into()),
    };
    let result = client.execute(command).await?;
    // Issuance prints a one-time secret: redirect stdout to a private file as documented.
    println!("{}", serde_json::to_string(&result)?);
    Ok(result.is_ok())
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match run().await {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
