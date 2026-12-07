use rolebook_axum_example::{AppState, app, fixture_session};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let base = std::env::var("ROLEBOOK_BASE_URL")?;
    // Exact loopback authority: fake credentials must never leave the local fixture.
    let authority = base
        .strip_prefix("http://")
        .and_then(|v| v.split('/').next());
    let loopback = authority.is_some_and(|a| {
        a == "127.0.0.1"
            || a.strip_prefix("127.0.0.1:")
                .is_some_and(|p| p.parse::<u16>().is_ok_and(|p| p > 0))
    });
    if !loopback {
        return Err("fixture demo requires an http://127.0.0.1 base URL".into());
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:8002").await?;
    eprintln!("Fixture-only fake auth demo at http://127.0.0.1:8002");
    axum::serve(listener, app(AppState::new(base, fixture_session)?)).await?;
    Ok(())
}
