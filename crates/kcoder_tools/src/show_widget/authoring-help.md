Create or read a managed visualization artifact in Studio. Render a new one with `{"title":"Sales","summary":"Two sales","widget_code":"<p>Sales: 2</p>"}`. Managed mode allows static HTML/SVG and inert chart, map or compound-interest declarations. No executable code, frames or external resources. See inline-visualization skill for templates.

Never invent, placeholder or borrow IDs. Update with widget_id and latest expected_revision. On conflict read latest. After a lost or unknown render result, read by `lookup_tool_call_id` (optional `lookup_attempt_id`). Repair only with repair_allowed, twice per task at most.

Storage proves neither rendering nor correctness. Explain conclusions in text. On its own line include `::kcoder-widget{widget_id="<receipt ID>" revision=<number>}` with actual receipt values.
