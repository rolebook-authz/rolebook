//! Sends the contract checks with the installed Rust client and prints each typed result.
use rolebook::{
    CheckRequest, DecisionClient, DecisionOutcome, Refused, ResourceRef, UnavailableCause,
};
use std::{error::Error, time::Duration};

fn describe(outcome: &DecisionOutcome) -> String {
    match outcome {
        DecisionOutcome::Allowed(decision) => {
            format!("allowed {} {}", decision.code.as_str(), decision.request_id)
        }
        DecisionOutcome::Denied(decision) => {
            format!("denied {} {}", decision.code.as_str(), decision.request_id)
        }
        // A timeout, redirect or dropped connection has its own cause.
        DecisionOutcome::Unavailable(UnavailableCause::Protocol(_)) => {
            "unavailable protocol".into()
        }
        DecisionOutcome::Unavailable(_) => "unavailable other".into(),
        DecisionOutcome::NoDecision(_) => "unexpected".into(),
    }
}

fn enforced(outcome: &DecisionOutcome) -> &'static str {
    match (outcome.enforce(), outcome) {
        (Ok(()), _) => "permit",
        (Err(Refused::Denied(code)), DecisionOutcome::Denied(decision))
            if code == decision.code =>
        {
            "refuse"
        }
        (Err(Refused::Unavailable), DecisionOutcome::Unavailable(_)) => "refuse",
        _ => "unexpected",
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [
        url,
        token,
        count,
        scope,
        subject_type,
        subject_id,
        resource_type,
        resource_id,
        action,
    ] = args.as_slice()
    else {
        return Err("expected 9 arguments".into());
    };
    let client = DecisionClient::builder(url)
        .bearer_token(token)
        .timeout(Duration::from_secs(10))
        .build()?;
    let check = CheckRequest::new(
        ResourceRef::new(subject_type, subject_id),
        ResourceRef::new(resource_type, resource_id),
        action,
    );
    for _ in 0..count.parse::<usize>()? {
        let outcome = client.check(scope, &check).await?;
        println!("{} {}", describe(&outcome), enforced(&outcome));
    }
    Ok(())
}
