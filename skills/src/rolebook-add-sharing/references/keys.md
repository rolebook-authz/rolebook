# Sharing secrets

Generate each key once. Ask the user to run the commands. The user stores the values as `SHARING_INVITATION_KEY` and `SHARING_LISTING_CURSOR_KEY` in the app's secret store. `.env.example` gets the names only. Use the same values on every instance. To rotate `listingCursorKey`, pass a list of at most 8 keys: the first key seals and every key opens. Never print, store, or commit a real key.

```sh
bun -e 'import { generateInvitationTokenKey } from "@rolebook/sharing"; console.log(generateInvitationTokenKey())'
bun -e 'import { generateListingCursorKey } from "@rolebook/sharing"; console.log(generateListingCursorKey())'
```
