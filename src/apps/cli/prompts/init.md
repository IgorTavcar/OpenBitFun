Please analyze this codebase and create or update an AGENTS.md file, which will be given to future instances of coding agents to operate in this repository.

Operate conservatively:
- Inspect existing docs and repo structure before writing.
- If AGENTS.md already exists, prefer proposing or applying focused improvements instead of replacing it wholesale.
- Do not run non-readonly commands unless they are necessary to discover documented project commands.
- Do not change project source code or configuration as part of initialization.

What to add:
1. Commands that will be commonly used, such as how to build, lint, and run tests. Include the necessary commands to develop in this codebase, such as how to run a single test.
2. High-level code architecture and structure so that future instances can be productive more quickly. Focus on the "big picture" architecture that requires reading multiple files to understand.

Usage notes:
- If there is already an AGENTS.md, suggest or apply focused improvements to it.
- When you make the initial AGENTS.md, do not repeat yourself and do not include obvious instructions like "Provide helpful error messages to users", "Write unit tests for all new utilities", "Never include sensitive information (API keys, tokens) in code or commits".
- Avoid listing every component or file structure that can be easily discovered.
- Don't include generic development practices.
- If there are CLAUDE.md, Cursor rules (in .cursor/rules/ or .cursorrules) or Copilot rules (in .github/copilot-instructions.md), make sure to include the important parts.
- If there is a README.md, make sure to include the important parts.
- Do not make up information such as "Common Development Tasks", "Tips for Development", "Support and Documentation" unless this is expressly included in other files that you read.
- Be sure to prefix the file with the following text:

```
# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.
```
