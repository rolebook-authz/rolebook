<!-- rolebook:requires sharing -->

# Missing from a list

1. An empty page with `exhausted: false` is not the end. Request the next page with the returned cursor.
2. `INVALID_CURSOR` after a deploy, or on another instance, means the instances do not share one `listingCursorKey`.
3. `TOO_MANY_ASSIGNMENTS` means the binding has more than 256 assignments.
4. The list action must be the action the user expects. A different action lists a different set.

<!-- /rolebook:requires -->
