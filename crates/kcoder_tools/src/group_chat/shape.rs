//! Shape check of model input against the tool's own schema. Unlike `parse_input`, a
//! fault names only schema-known field paths and the expected shape: never a value from
//! the input and never the name of a property the schema does not define. It supports
//! the subset schemars emits for the input types: local `$ref`, `allOf`, `anyOf`,
//! `enum`, `type`, object properties, `required`, `additionalProperties: false`, array
//! `items`, `minItems`/`maxItems`, string `minLength`/`maxLength` (Unicode scalars) and
//! integer `minimum`/`maximum`/`format`. Any other keyword in a group tool schema is a
//! defect; a test fails if one appears.
use serde_json::Value;

pub(super) struct ShapeFault {
    pub path: String,
    pub problem: String,
}

pub(super) fn check(schema: &Value, input: &Value) -> Result<(), ShapeFault> {
    walk(schema, schema, input, "")
}

fn resolve<'a>(root: &'a Value, mut schema: &'a Value) -> &'a Value {
    for _ in 0..8 {
        let Some(name) = schema
            .get("$ref")
            .and_then(Value::as_str)
            .and_then(|reference| reference.strip_prefix("#/definitions/"))
        else {
            break;
        };
        match root.get("definitions").and_then(|items| items.get(name)) {
            Some(target) => schema = target,
            None => break,
        }
    }
    schema
}

fn fault(path: &str, problem: impl Into<String>) -> ShapeFault {
    ShapeFault {
        path: if path.is_empty() {
            "input".to_string()
        } else {
            path.to_string()
        },
        problem: problem.into(),
    }
}

fn child(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.to_string()
    } else {
        format!("{path}.{key}")
    }
}

fn walk(root: &Value, schema: &Value, value: &Value, path: &str) -> Result<(), ShapeFault> {
    let schema = resolve(root, schema);
    if let Some(all) = schema.get("allOf").and_then(Value::as_array) {
        for part in all {
            walk(root, part, value, path)?;
        }
    }
    if let Some(any) = schema.get("anyOf").and_then(Value::as_array)
        && !any
            .iter()
            .any(|branch| walk(root, branch, value, path).is_ok())
    {
        let concrete: Vec<_> = any
            .iter()
            .filter(|branch| !is_null_schema(resolve(root, branch)))
            .collect();
        if concrete.len() == 1 && !value.is_null() {
            return walk(root, concrete[0], value, path);
        }
        let shapes: Vec<_> = any.iter().map(|branch| describe(root, branch)).collect();
        return Err(fault(path, format!("must be {}", shapes.join(" or "))));
    }
    if let Some(values) = schema.get("enum").and_then(Value::as_array)
        && !values.contains(value)
    {
        return Err(fault(path, format!("must be {}", describe(root, schema))));
    }
    let Some(kinds) = types(schema) else {
        return Ok(());
    };
    let Some(kind) = kinds.iter().copied().find(|kind| matches_kind(value, kind)) else {
        return Err(fault(path, format!("must be {}", describe(root, schema))));
    };
    match kind {
        "integer" => integer(schema, value, path),
        "string" => string(schema, value, path),
        "object" => object(root, schema, value, path),
        "array" => array(root, schema, value, path),
        _ => Ok(()),
    }
}

fn is_null_schema(schema: &Value) -> bool {
    schema.get("type").and_then(Value::as_str) == Some("null")
}

fn types(schema: &Value) -> Option<Vec<&str>> {
    match schema.get("type")? {
        Value::String(kind) => Some(vec![kind.as_str()]),
        Value::Array(kinds) => Some(kinds.iter().filter_map(Value::as_str).collect()),
        _ => None,
    }
}

fn matches_kind(value: &Value, kind: &str) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "integer" => value.is_u64() || value.is_i64(),
        "number" => value.is_number(),
        _ => false,
    }
}

fn integer_bounds(schema: &Value) -> (i128, i128) {
    let format_max = match schema.get("format").and_then(Value::as_str) {
        Some("uint8") => i128::from(u8::MAX),
        Some("uint16") => i128::from(u16::MAX),
        Some("uint32") => i128::from(u32::MAX),
        _ => i128::from(u64::MAX),
    };
    let read = |key: &str| {
        schema
            .get(key)
            .and_then(Value::as_f64)
            .map(|bound| bound as i128)
    };
    let min = read("minimum").unwrap_or(i128::from(i64::MIN));
    let max = read("maximum").map_or(format_max, |max| max.min(format_max));
    (min, max)
}

fn integer(schema: &Value, value: &Value, path: &str) -> Result<(), ShapeFault> {
    let number = value
        .as_u64()
        .map(i128::from)
        .or_else(|| value.as_i64().map(i128::from));
    let (min, max) = integer_bounds(schema);
    match number {
        Some(number) if (min..=max).contains(&number) => Ok(()),
        _ => Err(fault(
            path,
            format!("must be an integer from {min} to {max}"),
        )),
    }
}

/// JSON Schema string lengths count Unicode scalar values, not UTF-8 bytes.
fn string(schema: &Value, value: &Value, path: &str) -> Result<(), ShapeFault> {
    let Some(text) = value.as_str() else {
        return Ok(());
    };
    let count = text.chars().count() as u64;
    if let Some(min) = schema.get("minLength").and_then(Value::as_u64)
        && count < min
    {
        return Err(fault(
            path,
            format!("must contain at least {min} Unicode characters"),
        ));
    }
    if let Some(max) = schema.get("maxLength").and_then(Value::as_u64)
        && count > max
    {
        return Err(fault(
            path,
            format!("has {count} characters; shorten it to at most {max}"),
        ));
    }
    Ok(())
}

fn object(root: &Value, schema: &Value, value: &Value, path: &str) -> Result<(), ShapeFault> {
    let Some(fields) = value.as_object() else {
        return Ok(());
    };
    let empty = serde_json::Map::new();
    let properties = schema
        .get("properties")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let required = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|names| names.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_default();
    for name in &required {
        if !fields.contains_key(*name) {
            let expected = properties
                .get(*name)
                .map(|property| describe(root, property))
                .unwrap_or_else(|| "present".to_string());
            return Err(fault(
                &child(path, name),
                format!("is required and must be {expected}"),
            ));
        }
    }
    if schema.get("additionalProperties") == Some(&Value::Bool(false))
        && fields.keys().any(|key| !properties.contains_key(key))
    {
        let allowed: Vec<_> = properties.keys().map(String::as_str).collect();
        return Err(fault(
            path,
            format!(
                "contains a field this tool does not define; send only: {}",
                allowed.join(", ")
            ),
        ));
    }
    for (name, property) in properties {
        if let Some(field) = fields.get(name) {
            walk(root, property, field, &child(path, name))?;
        }
    }
    Ok(())
}

fn array(root: &Value, schema: &Value, value: &Value, path: &str) -> Result<(), ShapeFault> {
    let Some(items) = value.as_array() else {
        return Ok(());
    };
    let bound = |key: &str| {
        schema
            .get(key)
            .and_then(Value::as_u64)
            .and_then(|bound| usize::try_from(bound).ok())
    };
    if let Some(min) = bound("minItems")
        && items.len() < min
    {
        return Err(fault(path, format!("must contain at least {min} items")));
    }
    if let Some(max) = bound("maxItems")
        && items.len() > max
    {
        return Err(fault(path, format!("must contain at most {max} items")));
    }
    if let Some(item_schema) = schema.get("items") {
        for (index, item) in items.iter().enumerate() {
            walk(root, item_schema, item, &format!("{path}[{index}]"))?;
        }
    }
    Ok(())
}

fn describe(root: &Value, schema: &Value) -> String {
    let schema = resolve(root, schema);
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        let names: Vec<_> = values.iter().filter_map(Value::as_str).collect();
        return format!("one of: {}", names.join(", "));
    }
    if let Some(part) = schema
        .get("allOf")
        .and_then(Value::as_array)
        .and_then(|parts| parts.first())
    {
        return describe(root, part);
    }
    if let Some(any) = schema.get("anyOf").and_then(Value::as_array) {
        let shapes: Vec<_> = any.iter().map(|branch| describe(root, branch)).collect();
        return shapes.join(" or ");
    }
    let Some(kinds) = types(schema) else {
        return "a JSON value".to_string();
    };
    let shapes: Vec<String> = kinds
        .iter()
        .map(|kind| match *kind {
            "object" => "a JSON object".to_string(),
            "array" => "a JSON array".to_string(),
            "string" => "a string".to_string(),
            "boolean" => "true or false".to_string(),
            "null" => "null".to_string(),
            "integer" => {
                let (min, max) = integer_bounds(schema);
                format!("an integer from {min} to {max}")
            }
            _ => "a number".to_string(),
        })
        .collect();
    shapes.join(" or ")
}
