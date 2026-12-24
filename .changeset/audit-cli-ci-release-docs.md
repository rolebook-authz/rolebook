---
"@rolebook/cli": patch
---

Keep the generated Node server running when a request fails. The `sharing-route.ts` that `rolebook init`
writes for Express, Fastify and plain Node left errors unhandled. On Express and plain Node, a client
that disconnected during its request, or sent a method or URL the web `Request` refuses, could stop the
process. On Fastify such a request got no answer. The adapter now
answers 400 for a request it cannot read and 500 for an unexpected failure, which it logs. It also
answers 400 for a target that names another host, such as `//other.example/path`, which replaced
`PUBLIC_ORIGIN` in the same-origin check. It now throws at startup when `PUBLIC_ORIGIN` is not an
`http:` or `https:` URL, such as `localhost:3000`, which made it refuse every request. The WorkOS
`context.ts` now treats a cookie that is malformed or is not a sealed session as no session.

**Update existing projects.** `init` never overwrites a file, so upgrading the CLI does not change the
files it wrote earlier. Move `sharing-route.ts`, and `context.ts` if you use WorkOS, out of the way. Run
`rolebook init` again with the same options, then restore your own changes.

`init` now says when `package.json` needs `"type": "module"` to run the migration with `tsx`.
`rolebook what-if` accepts field names of up to 512 characters, the same limit as Core. The MCP Registry
listing names the current CLI version.
