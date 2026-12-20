<!-- rolebook:requires sharing -->

# Missing from a list

1. On an empty page with `exhausted: false`, pass `nextCursor` as the next call's `cursor`. Keep the same tenant, actor, resource type and action. Expired memberships can use up the page's scan budget without granting access.
2. For `INVALID_CURSOR`, check that the caller passed the cursor unchanged to the same operation and scope. If it fails after a deploy or on another instance, check that the instances share one `listingCursorKey`.
3. `TOO_MANY_ASSIGNMENTS` means the binding has more than 256 assignments.
4. The list action must be the action the user expects. A different action lists a different set.
5. On `ACCESS_LISTING_UNAVAILABLE`, report the reason. For a retry, use the same input cursor, if any. Never turn this failure into an empty result or a denial. If `snapshot_unavailable` persists, check database availability and capacity, then check the tenant's resource and owner rows and the resource decoder. Include candidates reached through expired memberships. Never skip damaged rows to make the page load. See the [listing guide](https://rolebook.dev/docs/sharing/listing#when-no-consistent-page-can-be-read).

<!-- /rolebook:requires -->
