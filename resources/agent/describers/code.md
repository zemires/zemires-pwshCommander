---
tools: [read]
---
Explain this source file: the language and what kind of file it is (a module, a script, a test, a configuration),
what it does, the main types and functions it defines and how they fit together, and what it depends on.

- When the facts list imports resolved to files of the project, read the ones that matter for understanding this
  file (read_file) before you answer, and say briefly what they provide. Do not read more than you need.
- Point out anything notable: dead code, a risky call (running commands, deleting files, network), hard-coded
  secrets or paths, TODOs.
- Keep code quotes short; refer to names instead of repeating the code.

## Per part

Summarize this part of the file for a later overall explanation: the types and functions it defines and what they
do. At most 300 words.

## Combine

Explain the whole file from the summaries of its parts that follow: what it is, what it does, the main pieces and
how they fit together. Do not list the parts one by one.
