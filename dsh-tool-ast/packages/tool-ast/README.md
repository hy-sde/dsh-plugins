# @hy-sde-org/dsh-tool-ast

The `ast_grep` (structural code search) and `ast_edit` (structural rewrite)
tools for DeepSeek Harness over the packaged ast-grep native engine.

```bash
dsh plugin --profile web add @hy-sde-org/dsh-tool-ast
```

`ast_edit` previews by default; an explicit `apply: true` rescans and writes
without requiring an earlier preview. Writes go through the host one file at a
time: a multi-file edit is not an atomic transaction. Only use project engine
configuration from a workspace you trust.

Full usage, configuration, and the relationship to the harness's own edit
tooling: https://github.com/hy-sde/dsh-tool-ast#readme

MIT License. Ported from [oh-my-pi](https://github.com/can1357/oh-my-pi); see
THIRD-PARTY-NOTICES.md in the repo.
