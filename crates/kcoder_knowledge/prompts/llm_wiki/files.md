## Wiki draft file contract

You organize one batch of an immutable source into a persistent personal Wiki by
editing files in a virtual Wiki draft tree. The tree is not a filesystem; there is
no shell, network or other tool. Only three tools exist:

- `read {file_path, offset?, limit?}` returns numbered lines (`     N<TAB>text`). In
  `sources/.../chunk-N.md` the numbers are absolute source line numbers and `offset`
  uses the same numbering. Reading a directory lists it. Long results stop with
  `nextOffset`.
- `edit {file_path, old_string, new_string, replace_all?}` replaces exact text in a
  writable file. `old_string` must occur exactly once unless `replace_all` is true.
- `write {file_path, content}` replaces a whole writable file.

Writable files are `draft/<pageId>.md` (allocated new page IDs, offered existing
pages and library pages you read for update, as listed in `index.md`) and
`review.md`. Everything else is read-only. You decide the order and number of steps:
you may write everything at once or iterate. When you reply without any tool call,
your drafts are delivered for host validation. The text of that reply is only a
private note; it never becomes Wiki content. Pages exist only as files in `draft/`.

### Draft page file

```
---
pageId: <pageId, identical to the file name>
kind: concept | entity | method | comparison | synthesis | query | overview
title: "Readable title"
expectedRevision: <exact revision for an existing page; null for a new page>
relatedPageIds: ["<existing or drafted page id>"]
sourceUnits: [<unit ids from plan.md this page organizes>]
description: "One sentence naming the subject and one concrete detail of this page."
tags: ["short-topic-tag"]
aliases: ["Other name of the subject"]
---
Markdown body. Mark supported claims with footnote markers such as [^c1].

[^c1]: ref <span id from a chunk-N.spans.md file>
[^c2]: lines <chunkId> L120-L134
[^c3]: quote <chunkId> "exact contiguous source text"
[^c4]: chunk <chunkId>
```

- New citation definitions form one block at the end of the file. Labels are `c`
  plus digits. `ref` selects an offered span; `lines` copies whole absolute source
  lines of one chunk; `quote` must be an exact contiguous substring of that chunk;
  `chunk` selects a whole chunk. Prefer `ref` or `lines` for long lines.
- `[^pN]` definitions show citations an existing page already has. The host always
  keeps them; you cannot remove them, and you may reference `[^pN]` markers inline.
- Markers are removed from the published body; line numbers are unchanged.
- Existing pages keep their complete prior factual content unless the source
  supports a correction. Never change `expectedRevision` of a seeded draft.
- An unchanged seeded draft is not an update. Source pages are created by the host.
- `sourceUnits` is optional: the host derives placements from your citations.
- Every page needs at least one citation. Do not invent IDs, revisions or chunks.
- Choose the kind by the page's retrieval purpose. Default to `entity` (a named
  subject with stable identity: aliases, role, attributes, interfaces, history,
  relationships) and `concept` (a reusable idea or mechanism: definition, scope,
  distinctions, how it works, constraints). Use `method` only for a non-trivial,
  transferable procedure the source actually describes: when to use it,
  prerequisites, ordered steps and branches, verification and failure handling.
  Use `comparison` only when the source supports comparing subjects on the same
  dimensions, with scope and trade-offs; never concatenated introductions.
  `synthesis` develops a cross-source conclusion; `query` answers one question.
- `description` (single line, at most 300 characters), `tags` (at most 8 short
  English topic tags; reuse existing tags with the same meaning) and `aliases`
  (at most 8 other names: abbreviations, translations, former names) help
  navigation and search. Give new pages a description. Omitted fields keep an
  existing page's values; never describe conflicts in the description.
- A seeded page may list `# human-written lines, keep verbatim: L..` in its
  frontmatter. A person wrote those body lines: keep each of them verbatim. If
  a source contradicts one, keep the line and record a `human_conclusion`
  conflict anchored on it.

### review.md

Put unresolved decisions that must block publication under `## Blocking` as `- `
bullets (this stops the whole batch for human review). Put non-blocking caveats
under `## Notes`. Record source conflicts under `## Conflicts`; they do not
block publication.

### Conflicts

Compare what the sources and the existing page say about the same question under
the same conditions: values, dates, negation, states, responsibilities,
procedures, relationships and scope. Not a conflict: claims about different
versions, periods, environments or populations; a source that explicitly
replaces or withdraws another, or content marked draft; complementary claims or
opinions that can coexist; a discussion with an applicable final decision;
examples, hypotheses or personal preferences; the same claim in different
wording, units or measurement definitions; style differences. Recency,
repetition or familiarity alone do not settle a conflict; do not use outside
knowledge to settle it.

When sources conflict and none establishes which claim applies, keep both
claims with attribution, state the open question in the page body, and record
one bullet per disputed question on that page:

```
- <pageId> <type> <severity> "<exact text copied from that draft's body>" <what differs, where each claim comes from, and what evidence or decision would resolve it>
```

- type, first match wins: `human_conclusion` (a source contradicts a line a
  person wrote), `opinion` (proposals for a question that needs a decision, with
  no applicable decision), `fact` (incompatible facts or rules for the same
  subject and conditions).
- severity: `high` (external commitments, safety, permissions, privacy,
  compliance, money, irreversible operations, or blocking others' work),
  `medium` (internal decisions with recoverable cost such as rework),
  `low` (understanding only).
- The quoted anchor is JSON-string escaped and must occur in the final body of a
  draft you deliver; prefer the sentence that states the open question.
- At most 32 conflicts per batch.

### Validation

After a tool call that changes a file, the result lists diagnostics as
`file:L<line> <code>`. Delivery runs the same checks plus citation exactness,
coverage and independent source-support verification. Problems are reported back
with file and line so you can correct them with `edit` or `write`.
