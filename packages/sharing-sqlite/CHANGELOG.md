# @rolebook/sharing-sqlite

## 1.2.1

### Patch Changes

- Restores support for `@rolebook/sharing` 1.0.0 and 1.1.0. In SQLite adapter 1.2.0, importing the package or its `/guardrails` entry point failed because those peers lack the owner inventory exports. The adapter now omits `readOwnerInventory` on Sharing 1.x. On Sharing 2.x it still supports owner inventory and uses Sharing's own `OwnerInventoryUnavailableError`.

  Skills unchanged: the existing SQLite installation and setup steps still apply, and the peer range is unchanged.
