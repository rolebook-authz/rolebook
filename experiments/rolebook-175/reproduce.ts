/**
 * ROLEBOOK-175 reproducer. Run from anywhere in the repository, after `bun ci`:
 *
 *   bun experiments/rolebook-175/reproduce.ts
 *
 * It applies strict-point.patch to a temporary copy of the committed tree (`git archive HEAD`),
 * installs and builds that copy, and runs the experiment's checks there. The checkout itself is
 * never changed. It fails when the patch no longer applies, when a check fails, when the strict
 * tests that pass are not exactly the listed ones, or when a public declaration mentions the
 * experiment. README.md beside this file explains the experiment and the patch.
 */
import { checkPatchedCopy, reproduce } from "../reproducer";
import { STRICT_POINT } from "./experiment";

await reproduce(STRICT_POINT.ticket, () => checkPatchedCopy([STRICT_POINT]));
