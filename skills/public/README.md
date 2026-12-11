# Rolebook skills

Skills that teach your coding agent to add Rolebook authorization and sharing to an app the right way.

```sh
# Every detected agent tool. plugins@1.3.6
npx plugins@1.3.6 add {{repo}}
npx plugins@1.3.6 add {{repo}} --target claude-code   # one tool: claude-code, cursor, codex, grok, kimi, github-copilot, vscode
npx plugins@1.3.6 discover {{repo}}                   # dry run

# Skills only, into the current project (add -g for every project). skills@1.7.4, Node 22.20+
npx skills@1.7.4 add {{repo}}
npx skills@1.7.4 add {{repo}} --skill rolebook-setup -a claude-code
```

Claude Code without either CLI:

```text
/plugin marketplace add {{repo}}
/plugin install rolebook@rolebook
```

Docs: https://rolebook.dev/docs/agents/skills
