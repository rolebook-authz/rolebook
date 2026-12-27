---
"@rolebook/offline": patch
---

Bundle and trust lease decoding now stops at the third `.` separator. Before, it read the whole input, up to the size limit, and kept the position of every separator before it refused. The failure reasons, the wire format and the public API are the same.

Docs unchanged: the offline guide already describes the compact format, size limits and failure reasons, and none of them change.

Skills unchanged: no skill describes how offline bundles or trust leases are decoded.
