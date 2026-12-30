//! Discovery affects later requests. Attached tools can be called directly and
//! deferred tools keep the existing execution envelope.

use kcoder_tools::Tool;
use kcoder_tools::tool_execute::ToolExecuteTool;
use kcoder_tools::tool_search::ToolSearchTool;

#[test]
fn discovery_tools_explain_the_next_request_boundary() {
    let search = ToolSearchTool.description();
    let execute = ToolExecuteTool.description();
    assert!(search.contains("In a later request, call attached built-ins directly"));
    assert!(search.contains("Use ToolExecute for deferred extensions"));

    for (name, description) in [("tool_search", &search), ("tool_execute", &execute)] {
        assert!(
            !description.contains("already_available"),
            "{name} must not describe attached tools as notable search results: {description}"
        );
    }
    assert!(
        search.contains("no tool attached to this request covers"),
        "tool_search must state that attached tools are excluded: {search}"
    );
    assert!(
        search.contains("ToolExecute"),
        "tool_search must name the deferred execution route: {search}"
    );
}
