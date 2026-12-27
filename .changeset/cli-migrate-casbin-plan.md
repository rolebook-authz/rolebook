---
"@rolebook/cli": minor
---

`rolebook migrate casbin --emit-plan --json --import-id <id> --resource-type <type>` plans the import of a recognized Casbin model and policy. It prints the plan, or creates a new private file with `--out <path>` and never replaces an existing one. The file appears there only once it is complete. A refused plan exits 1 with redacted JSON and writes nothing. It needs `@rolebook/migrate` 1.1.0 or later. The check without `--emit-plan` and `rolebook migrate plan` are unchanged.

Skills unchanged: no skill describes the migrate commands.
