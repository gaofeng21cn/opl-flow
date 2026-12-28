# Third-Party Notices

## Bundled Antigravity Plugins

OPL Flow bundles the following plugins under the MIT License. The bundled
copies retain the full upstream license texts.

| Upstream | Bundled Baseline | Copyright | License |
| --- | --- | --- | --- |
| [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast) | `0.4.1` (`v0.4.1@801003b`) | Copyright (c) 2026 agy-fast contributors | [MIT](assets/antigravity-plugins/agy-fast/LICENSE) |
| [cxgit12138/codex-supervisor](https://github.com/cxgit12138/codex-supervisor) | `1.5.4` (`v1.5.4@0dd84fc` + OPL patches) | Copyright (c) 2026 cxgit12138 | [MIT](assets/antigravity-plugins/codex-supervisor/LICENSE) |

## Matt Pocock Skills

The following bundled development references are adapted from
[`mattpocock/skills`](https://github.com/mattpocock/skills), licensed under the
MIT License:

| Current local path under `skills/software-development/references/` | Upstream path | Reference |
| --- | --- | --- |
| `architecture/grill/` | `skills/engineering/grill-with-docs` | `d1478fcb140db0b93c0c8df17bcfd311844749d0` |
| `architecture/improve/` | `skills/engineering/improve-codebase-architecture` | `d1478fcb140db0b93c0c8df17bcfd311844749d0` |
| `prototype/` | `skills/engineering/prototype` | `d1478fcb140db0b93c0c8df17bcfd311844749d0` |
| `architecture/map.md` | `skills/engineering/zoom-out` | `221ffca96736afefdc08ca7cf0b3965e9ea83f41` |

The first three entries follow v1.3.2, including the domain-modeling glossary
convention. The map retains the original zoom-out reference, which upstream
removed. OPL maintains the local routing and project-specific decisions.

```text
MIT License

Copyright (c) 2026 Matt Pocock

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

## DeepSeek Harness

OPL Flow includes adapted developer Skill guidance and a browser GIF encoder
derived from DeepSeek Harness:

- source: `https://github.com/deepseek-ai/deepseek-harness`
- original adaptation: `141eb6fef83422698aef7a981029e843e8161534`
- reviewed master revision: `2e39e70496aa02986ca6a820c5d497e816b69d7e`
- reviewed commit date: `2026-11-18`
- current adapted paths under `skills/software-development/references/`:
  `review.md`, `docs/`, `architecture/simplification-audit.md`,
  `github/stacked-prs/`, and `browser-evidence/`

The adaptations preserve the focused capabilities while replacing
DeepSeek-Harness-specific paths, commands, fixed Agent Notes storage, and
repository policy with OPL Flow owners and target-repository contracts.

The upstream project is licensed under the MIT License:

```text
MIT License

Copyright (c) 2026 DeepSeek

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

## Agent Skills: Doubt-Driven Development

`skills/software-development/references/delivery/guide.md` includes adapted decision-review guidance
from Addy Osmani's `doubt-driven-development` Skill:

- source: `https://github.com/addyosmani/agent-skills`
- inspected commit: `8c99fa36d90068c82d547f7c12a9d67a3e95f4ee`
- release: `0.6.17` (2026-11-18)
- current adapted path: `skills/software-development/references/delivery/guide.md`

The adaptation keeps bounded disproof for consequential decisions while
removing Claude-Code-specific personas, mandatory reviewer creation,
per-cycle cross-model prompts, and a separate checklist workflow.

The upstream project is licensed under the MIT License:

```text
MIT License

Copyright (c) 2025 Addy Osmani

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
