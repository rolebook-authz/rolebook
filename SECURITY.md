# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's private vulnerability reporting
flow:
[open a private security advisory](https://github.com/rolebook-authz/rolebook/security/advisories/new).

Do not include vulnerability details, proof-of-concept code, credentials, or affected
customer data in public issues, discussions, or pull requests.

A useful private report includes:

- affected package version or commit;
- a minimal reproduction and the observed versus expected authorization result;
- impact, prerequisites, and whether the issue can cause an unintended allow, cross-tenant leak,
  denial, or availability problem; and
- any mitigation already applied.

## Scope and supported versions

Security fixes target the current `@rolebook/core` 1.x line and current 1.x companion packages on
the default branch.

In scope: unintended allows, explicit-deny bypasses, cross-tenant data or grant leaks, privilege
escalation across delegation ceilings, and fail-open behavior on malformed or missing inputs.
Out of scope: inaccurate authentication, role assignments, or resource snapshots supplied by the
calling application (see [the security model](docs/SECURITY_MODEL.md) for the trust boundary).

## Handling expectations

Maintainers will acknowledge a report, assess reproducibility and impact, and coordinate a
fix or mitigation through the private report. Please allow time for that assessment before
public disclosure.

This document does not represent any version as externally audited or certified. See
[the security model](docs/SECURITY_MODEL.md) for trust boundaries and limitations, and
[docs/RELEASING.md](docs/RELEASING.md#support-compatibility-and-deprecation) for supported runtimes,
versioning, and independent assurance boundaries.
