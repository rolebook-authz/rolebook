# Rolebook Decision Service on Railway

Run a private authorization sandbox using the published Rolebook packages. A single
client can ask whether Alice can read or update project Atlas in the demo workspace.
The same call works from an HTTP client or a Rolebook decision SDK. No database,
volume, sign-in provider or Console account is needed.

This is a fixed example. Never use these synthetic decisions to grant access to real data.
The token authenticates a single demo caller. It does not authenticate application users.

## Deploy and verify

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/rolebook-decision-service)

Choose **Deploy Now** and wait for `rolebook-decisions` to become ready. Each installation generates its own caller token. Leave the service private.

With the [Railway CLI](https://docs.railway.com/cli/ssh) linked to the new project and environment and an SSH key registered, run:

```sh
railway ssh --service rolebook-decisions -- node /app/smoke.mjs
```

Expect `Read allowed, update denied. Health and caller checks passed.` If you already have a shell inside the service, run `node /app/smoke.mjs` there.

To try a request from a sibling service, use the private hostname on port 8080.
Pass the demo token through a service variable reference. See [smoke.mjs](./smoke.mjs)
for the exact headers and request body. Only send the token to this service.

Railway meters hosting even when the demo has no traffic. Delete the project when you finish testing. Rolebook may earn a share of [eligible hosting usage](https://docs.railway.com/templates/kickbacks).

## Test locally

From the repository root with Docker and OpenSSL available, run:

```sh
sh examples/railway-decision-service/test.sh
```

The test builds the image and expects two deliberate startup failures for empty and
malformed tokens. It then generates a fresh token, uses a read-only container with
networking disabled except for loopback, checks a nondefault port and removes the container.
No ports are published. The last line should say "Read allowed, update denied. Health and caller checks passed."

## Replace the demo before production

Replace the entire demo verifier and static authority provider with your qualified issuer
and tenant-scoped data source. Configure TLS, rate limits and operational budgets for your
trust boundary. See [deployment responsibilities](https://rolebook.dev/docs/decision-service#deployment-responsibilities).
A completed denial also returns HTTP 200. Only a successful decision with `allowed: true`
authorizes the requested operation.

## Maintainers: create a test draft

Use these steps only to test template changes separately from the published listing. Use the Dockerfile on `main` because a pull request branch can disappear after merge.

1. Open [Workspace Templates](https://railway.com/workspace/templates), choose **New Template**,
   then **Add New** and select a GitHub repository. Use
   `https://github.com/rolebook-authz/rolebook/tree/main` as the source.
2. Name the service `rolebook-decisions`. Set **Root Directory** to
   `/examples/railway-decision-service`. Railway detects the Dockerfile there.
   Keep public networking off, with no HTTP domain or TCP proxy.
3. Set `PORT` to `8080`. For `ROLEBOOK_DEMO_TOKEN`, paste the expression below as
   the value so each installation generates its own 64-character lowercase hex token.
   Never save a real token in the template, repository or logs.

   ```text
   ${{secret(64, "abcdef0123456789")}}
   ```

4. In the template's service settings, set the health check path to `/readyz` with
   a 60-second timeout and the restart policy to **On Failure** with 3 retries.
   If a setting is unavailable in the editor, document it as a manual step and set it
   on each installed service. New services cannot use [legacy Config as Code](https://docs.railway.com/infrastructure-as-code).
5. Choose **Create Template** and leave it unpublished. Reopen the draft and check the
   branch, root, variables, deployment settings and private networking. Confirm that
   there are no copied credentials or references to another project.

The [standalone editor](https://docs.railway.com/templates/create) needs no source project.
If generating from an existing project instead, check the project member's GitHub access
and [deployment trigger](https://docs.railway.com/deployments/github-autodeploys) first.
A successful deployment from a public repository alone does not establish that
`railway templates create` can generate a draft.

### Verify the saved draft

Deploy the saved template into two disposable projects from the Railway dashboard.
Hosting is metered even when the demo has no traffic.

- In each installation, verify the root directory, port, health check, restart settings
  and absence of public networking. Check Railway's deployment status separately.
  Calling `/readyz` yourself cannot verify that Railway used it as a deployment check.
- Once each deployment succeeds, run `node /app/smoke.mjs` in its service shell.
  Expect `Read allowed, update denied. Health and caller checks passed.` on both.
- To compare tokens without displaying them, run this command in each service shell.
  The two fingerprints must differ. The service validates the token format at startup.

  ```sh
  node -e 'console.log(require("node:crypto").createHash("sha256").update(process.env.ROLEBOOK_DEMO_TOKEN).digest("hex").slice(0, 16))'
  ```

- Remove both disposable projects after testing and confirm cleanup in Railway.
