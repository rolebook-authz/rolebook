---
"@rolebook/better-auth": patch
---

Membership activation reads user and membership rows in statements of up to 64 keys. Before, it sent one query for each enrolled member and one for each source row outside the enrollment. The checks on each row, and the errors when one fails, are the same.

Docs unchanged: activation accepts and refuses the same installations with the same errors.

Skills unchanged: the activation steps are the same, and no skill describes its queries.
