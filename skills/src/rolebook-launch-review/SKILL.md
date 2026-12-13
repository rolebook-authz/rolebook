---
name: rolebook-launch-review
description: "Reviews an app that uses Rolebook for common access-control mistakes before launch and reports each finding with file, line, risk, and fix, changing nothing unless asked. Use when the user asks for a security or access review, a pre-launch or production-readiness check, or an audit of how roles, tenants, and permission checks are wired."
license: Apache-2.0
compatibility: "TypeScript projects using Rolebook (Node 24+ or Bun 1.4+)."
---

# Review before launch

Review the app for common access mistakes. Read only, until the user picks findings to fix.

<!-- rolebook:requirements -->

## Map the app

1. List every server entry point: routes, server actions, API handlers, jobs, and webhooks.
2. List every Rolebook call site.

## Run the checklist

Follow `references/checklist.md`. Take every item that is present, in order. Give each a verdict: pass, finding, or not applicable, with the evidence.

## Review list endpoints

For [authorized lists](https://rolebook.dev/docs/authorized-lists), check that each page reloads authority, preserves tenant boundaries and returns only approved fields. Compare list results and totals with independent point decisions. Check that relationship lookups distinguish a missing row from a stored null and that a failed query never returns partial data. See the [query testkit guide](https://rolebook.dev/docs/query-testkit).

## Report

1. Make a table. Severity is `high` when someone can reach data they should not, `medium` when a fault fails open or leaks existence, and `low` for hygiene.
2. For each finding, include the file and line, what is wrong, and the fix.
3. Sort highest severity first.
4. Ask which findings to fix. Fixing uses the matching skill.

## Check your work

1. Every present item has a verdict.
2. Every finding has a file and a line.
3. Nothing changed before the user chose.
