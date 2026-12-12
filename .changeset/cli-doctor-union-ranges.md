---
"@rolebook/cli": patch
---

`rolebook doctor` now checks a Rolebook peer range that is a union of caret ranges, such as `^1.0.0 || ^2.0.0` (the form the packages that accept Sharing 1.x and 2.x publish). Before, it reported such a range as unchecked for every installed version, so an incompatible peer only warned and `doctor` could exit successfully. A union matches when any of its caret ranges does; a union with another kind of range is still reported as unchecked unless one of its caret ranges matches.
