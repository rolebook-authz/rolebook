---
"@rolebook/cli": minor
---

`rolebook migrate casbin --model <path> --policy <path>` checks a Casbin model and its policy CSV with `@rolebook/migrate/casbin` and prints a report, or JSON with `--json`. It exits 0 when the files are recognized, 1 when they need review or are refused, and 2 when the command could not run. It needs `@rolebook/migrate` 1.1.0 or later. `rolebook migrate plan` is unchanged.

Skills unchanged: no skill describes the migrate commands.
