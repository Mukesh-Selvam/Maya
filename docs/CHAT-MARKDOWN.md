# Chat message formatting

Completed messages use a bounded, dependency-free parser. While a response is
streaming, its content stays plain text. The renderer builds React elements
from parsed text and never injects HTML.

## Supported grammar

The parser recognizes:

- Paragraphs separated by blank lines and headings with one to six `#` marks.
- Block quotes beginning with `>` (up to three leading spaces).
- Unordered `-`, `*`, `+` and ordered `1.` / `1)` lists, including nesting.
- Fenced code blocks using three or more backticks and an optional simple
  language name. An unclosed fence consumes the rest of the message as code.
- Inline code using one backtick and simple links in `[label](URL)` form.
- Image syntax `![alt](URL)` as non-interactive alt text and URL. Images are
  never loaded or fetched.

Nested link labels, nested parentheses in destinations, inline emphasis, raw
HTML interpretation, and reference-style links are not supported. They remain
visible as text. Code highlighting is a small local tokenizer for common
JavaScript, TypeScript, JSON, Python, and shell tokens; it does not execute
code. Each code block has a keyboard-focusable scroll area and a user-click
Copy button. There is no run action.

## Bounds and fallback

The parser accepts at most 100,000 UTF-16 code units per message, 16,384 code
units per line, 4,000 parsed blocks, and eight nested quote/list levels. If any
limit is exceeded, the completed message is rendered as plain text without an
error banner. These limits bound both parsing and resulting UI structure.

Markdown links are buttons, not anchors. A click asks the main process to
validate the URL again and show a native link-confirmation dialog, separate
from policy approval, containing the complete normalized URL and host. HTTPS
is supported; HTTP displays an additional unencrypted-traffic warning. Other
schemes, control characters, and embedded credentials are rejected. If visible
link text differs from the URL, the confirmation flags the mismatch and shows
the sanitized visible text. Window-open requests and renderer navigations are
denied by default.
