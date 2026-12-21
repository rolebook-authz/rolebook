# Rolebook Decision Service on Railway

Run a private authorization sandbox using the published Rolebook packages. A single
client can ask whether Alice can read or update project Atlas in the demo workspace.
The same call works from an HTTP client or a Rolebook decision SDK. No database,
volume, sign-in provider or Console account is needed.

This is a fixed example. Never use these synthetic decisions to grant access to real data.
The token authenticates a single demo caller. It does not authenticate application users.

## Test locally

From the repository root with Docker and OpenSSL available, run:

```sh
sh examples/railway-decision-service/test.sh
```

The test builds the image and expects two deliberate startup failures for empty and
malformed tokens. It then generates a fresh token, uses a read-only container with
networking disabled except for loopback, checks a nondefault port and removes the container.
No ports are published. The last line should say "Read allowed, update denied. Health and caller checks passed."

## Configure the source service

1. In a new Railway project, connect the Rolebook GitHub repository at a revision containing
   this example. Set **Root Directory** to `/examples/railway-decision-service` and
   **Config File** to `/examples/railway-decision-service/railway.json`. The latter
   is relative to the repository even with a service root. The Dockerfile installs only the
   pinned npm packages from this directory. The image runs as a non-root user.
2. Keep the service private with no public domain or TCP proxy. Set `PORT` to `8080`.
   Set `ROLEBOOK_DEMO_TOKEN` to a new 64-character lowercase hex secret generated
   with `openssl rand -hex 32`. Keep it out of the repo, template defaults and logs.
3. Deploy. Railway checks `/readyz` for up to 60 seconds. In the service shell,
   run `node /app/smoke.mjs`. It reads the token from the environment, uses loopback
   and checks both health endpoints, rejected callers and the two decisions.
4. To try the request from a sibling service, use the private hostname on port 8080.
   Pass the demo token through a service variable reference. See [smoke.mjs](./smoke.mjs)
   for the exact headers and request body. Only send the token to this service.

## Generate the template

Generate an unpublished template from that isolated project. With Railway CLI 5.78.0,
use `railway templates create --project <project-id> --environment <environment-id>`.
In the template editor check the source branch, root, config path, port and private networking.
Replace the source token with this Railway template expression before sharing any draft:

```text
${{secret(64, "abcdef0123456789")}}
```

Describe the variable as "Private demo bearer token, generated separately for every installation".
Check there are no other credentials, project references or public domains. Deploy the draft
into a clean project and run the smoke test again. Check that installations have independent
tokens without printing them. Remove disposable resources to stop ongoing usage charges.

A draft earns no commission. If published, Rolebook may earn a share of the hosting usage
from deployments through the template. See [Railway's terms](https://docs.railway.com/templates/kickbacks).
Hosting is metered even when the demo has no traffic.

## Replace the demo before production

Replace the entire demo verifier and static authority provider with your qualified issuer
and tenant-scoped data source. Configure TLS, rate limits and operational budgets for your
trust boundary. See [deployment responsibilities](https://rolebook.dev/docs/decision-service#deployment-responsibilities).
A completed denial also returns HTTP 200. Only a successful decision with `allowed: true`
authorizes the requested operation.
