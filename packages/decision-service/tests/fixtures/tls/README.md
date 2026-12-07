# TLS Test Fixtures

Every certificate and private key in this directory (`ca.pem`, `other-ca.pem`, `server.pem`, `server.key`, `client.pem`, `client.key`, `rogue.pem`, `rogue.key`, `utf8-subject.pem`) is a self-signed test-only fixture issued under `CN=Rolebook Test-Only CA`.

These keys are used exclusively by unit and container TLS tests in `packages/decision-service/tests/`, are excluded from the decision-service Docker build context via `Dockerfile.dockerignore`, and are never used for any real service or deployment.
