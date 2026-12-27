---
"@rolebook/migrate": minor
---

`@rolebook/migrate/casbin` adds `analyzeCasbin`, which reads the text of a Casbin model and its policy CSV and reports whether they have the domain role shape the migration guide covers. The report names fixed finding codes, lines and totals, and never text from the files. It runs no matcher, plans no import and never authorizes a cutover. Input that is over a limit or cannot be read with certainty is refused.

Skills unchanged: no skill describes migrating from Casbin or the migration package.
