# Third-Party Notices

This project incorporates code or behavior derived from the following projects under the MIT License.

## oh-my-pi

- **Project**: <https://github.com/can1357/oh-my-pi>
- **License**: MIT
- **Copyright**: Copyright (c) 2025 Mario Zechner; Copyright (c) 2025-2026 Can Bölük
- **Derived modules**: git diff parsing, commit planning and application, conventional commit handling, and model-facing review behavior.

## DeepSeek Harness

- **Project**: <https://github.com/deepseek-ai/deepseek-harness>
- **License**: MIT
- **Copyright**: Copyright (c) 2026 DeepSeek
- **Derived modules**: Cordis git service integration, durable worktree pool, copy-on-write engine, and model-facing git tools.

## treehouse

- **Project**: <https://github.com/kunchenguid/treehouse>
- **License**: MIT
- **Copyright**: Copyright (c) 2026 kunchenguid
- **Derived behavior**: durable worktree leases and treehouse-compatible pool-state field names.

## git-cow

- **Project**: <https://github.com/gabrielkoerich/git-cow>
- **License**: MIT
- **Copyright**: Copyright (c) 2026 Gabriel Koerich
- **Derived behavior**: persistent template refresh and copy-on-write worktree population strategy.

## @hy-sde-org/effect

The git service's subprocess runner uses [`@hy-sde-org/effect`](https://www.npmjs.com/package/@hy-sde-org/effect), a trimmed source fork of [`effect`](https://github.com/Effect-TS/effect) `packages/effect` at tag `effect@4.0.5` (commit `7f524e25cfb49a71ac39b0f44278d08d40dda5de`). The fork carries only the combinator core and its closed dependency set.

- **License**: MIT
- **Copyright**: Copyright (c) 2023 Effectful Technologies Inc.

The MIT terms applicable to these derived portions are:

```text
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 DeepSeek
Copyright (c) 2026 kunchenguid
Copyright (c) 2026 Gabriel Koerich
Copyright (c) 2023 Effectful Technologies Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
