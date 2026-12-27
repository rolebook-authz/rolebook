---
"@rolebook/migrate": minor
---

`@rolebook/migrate/casbin` adds `planCasbinImport`, which plans the import of a Casbin model and policy CSV that `analyzeCasbin` recognizes. It resolves role links inside each Casbin domain and returns one Rolebook policy with an `ImportPlan` for each domain, denies included. Everything else is refused whole, with fixed codes and no text from the files, and so is a plan longer than 67,108,864 UTF-16 code units as indented JSON. A plan never authorizes a cutover. `analyzeCasbin` is unchanged.

Skills unchanged: no skill describes migrating from Casbin or the migration package.
