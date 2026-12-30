// The accepted tokens are a subset of argument mode in Windows PowerShell 5.1.
// Reuse the exact argument spellings; only command names are resolved here.
#[derive(Clone, Copy)]
enum Token<'a> {
    Word(&'a str),
    Quoted(&'a str),
    InlineParameter { name: &'a str, spelling: &'a str },
    Boolean(&'a str),
    Comma,
    Pipe,
    StatementEnd,
}

impl<'a> Token<'a> {
    fn value(self) -> Option<&'a str> {
        match self {
            Self::Word(word) => Some(word),
            Self::Quoted(raw) => Some(&raw[1..raw.len() - 1]),
            Self::InlineParameter { .. }
            | Self::Boolean(_)
            | Self::Comma
            | Self::Pipe
            | Self::StatementEnd => None,
        }
    }

    fn parameter_name(self) -> Option<&'a str> {
        match self {
            Self::Word(word) => word.strip_prefix('-'),
            Self::InlineParameter { name, .. } => Some(name),
            _ => None,
        }
    }
}

fn argument_end(rest: &str) -> usize {
    rest.find([' ', '\t', ',', '|', ';', '\r', '\n'])
        .unwrap_or(rest.len())
}

fn split_inline_parameter(rest: &str) -> Option<(&str, &str)> {
    let (parameter, tail) = rest.split_once(':')?;
    let name = parameter.strip_prefix('-')?;
    (name.starts_with(|ch: char| ch.is_ascii_alphabetic())
        && name.bytes().all(|byte| byte.is_ascii_alphanumeric()))
    .then(|| (name, tail.trim_start_matches([' ', '\t'])))
}

fn tokenize(command: &str) -> Option<Vec<Token<'_>>> {
    if command.len() > 4096
        || command
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\t' | '\r' | '\n'))
    {
        return None;
    }
    let mut tokens = Vec::new();
    let mut rest = command;
    loop {
        rest = rest.trim_start_matches([' ', '\t']);
        let Some(first) = rest.chars().next() else {
            break;
        };
        if first == '-'
            && let Some((name, tail)) = split_inline_parameter(rest)
        {
            tokens.push(Token::InlineParameter {
                name,
                spelling: &rest[..rest.len() - tail.len()],
            });
            rest = tail;
            let end = argument_end(rest);
            let word = &rest[..end];
            // The two read-only automatic constants are allowed only as the
            // argument of an inline switch. Other variables still fail lexing.
            if word.eq_ignore_ascii_case("$true") || word.eq_ignore_ascii_case("$false") {
                tokens.push(Token::Boolean(word));
                rest = &rest[end..];
            }
            continue;
        }
        match first {
            ',' | '|' => {
                tokens.push(if first == ',' {
                    Token::Comma
                } else {
                    Token::Pipe
                });
                rest = &rest[1..];
            }
            ';' | '\n' => {
                tokens.push(Token::StatementEnd);
                rest = &rest[1..];
            }
            '\r' => {
                rest = rest.strip_prefix("\r\n")?;
                tokens.push(Token::StatementEnd);
            }
            quote @ ('\'' | '"') => {
                let end = rest[1..].find(quote)? + 2;
                let value = &rest[1..end - 1];
                if value.chars().any(|ch| {
                    matches!(
                        ch,
                        '`' | '\r' | '\n' | '\u{2018}'..='\u{201f}' | '\u{2028}' | '\u{2029}'
                    ) || (quote == '"' && ch == '$')
                }) || !rest[end..].is_empty()
                    && !rest[end..].starts_with([' ', '\t', ',', '|', ';', '\r', '\n'])
                {
                    return None;
                }
                tokens.push(Token::Quoted(&rest[..end]));
                rest = &rest[end..];
            }
            _ => {
                let end = argument_end(rest);
                let word = &rest[..end];
                if !word.chars().all(|ch| {
                    ch.is_alphanumeric()
                        || matches!(
                            ch,
                            '.' | '_' | '-' | '+' | ':' | '\\' | '/' | '*' | '?' | '[' | ']'
                        )
                }) {
                    return None;
                }
                tokens.push(Token::Word(word));
                rest = &rest[end..];
            }
        }
    }
    Some(tokens)
}

#[derive(Clone, Copy)]
enum Value {
    Path,
    LiteralPath,
    Text,
    Property,
    Count,
    ContextLines,
    JsonDepth,
    OneOf(&'static [&'static str]),
}

impl Value {
    fn accepts(self, value: &str) -> bool {
        match self {
            Self::Path | Self::LiteralPath => file_path(value, matches!(self, Self::Path)),
            Self::Text => true,
            Self::Property => {
                !value.is_empty()
                    && value.chars().all(|ch| {
                        ch.is_alphanumeric() || matches!(ch, ' ' | '_' | '-' | '*' | '?' | '.')
                    })
            }
            Self::Count => {
                value.bytes().all(|byte| byte.is_ascii_digit()) && value.parse::<u32>().is_ok()
            }
            Self::ContextLines => {
                value.bytes().all(|byte| byte.is_ascii_digit())
                    && value.parse::<u16>().is_ok_and(|count| count <= 1024)
            }
            Self::JsonDepth => {
                value.bytes().all(|byte| byte.is_ascii_digit())
                    && value
                        .parse::<u8>()
                        .is_ok_and(|depth| (1..=100).contains(&depth))
            }
            Self::OneOf(values) => values
                .iter()
                .any(|candidate| value.eq_ignore_ascii_case(candidate)),
        }
    }
}

fn file_path(path: &str, wildcard: bool) -> bool {
    let tail = match path.split_once(':') {
        Some((drive, tail)) if drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic() => {
            let Some(tail) = tail.strip_prefix(['\\', '/']) else {
                return false;
            };
            tail
        }
        Some(_) => return false,
        None if path.trim().is_empty() => return false,
        None => path,
    };
    !tail.starts_with(['\\', '/', '-'])
        && tail
            .split(['\\', '/'])
            .all(|component| !is_dos_device_name(component))
        && tail.chars().all(|ch| {
            ch.is_alphanumeric()
                || matches!(
                    ch,
                    ' ' | '.'
                        | '_'
                        | '-'
                        | '\\'
                        | '/'
                        | '('
                        | ')'
                        | '['
                        | ']'
                        | '+'
                        | ','
                        | '@'
                        | '!'
                        | '~'
                        | '#'
                        | '$'
                        | '%'
                )
                || wildcard && matches!(ch, '*' | '?')
        })
}

fn is_dos_device_name(component: &str) -> bool {
    let stem = component
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|number| {
                matches!(
                    number,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
}

#[derive(Clone, Copy)]
enum Parameter {
    Switch,
    Scalar(Value),
    List(Value),
    Context,
}

const PATH: Parameter = Parameter::List(Value::Path);
const LITERAL_PATH: Parameter = Parameter::List(Value::LiteralPath);
const TEXT: Parameter = Parameter::Scalar(Value::Text);
const TEXTS: Parameter = Parameter::List(Value::Text);
const PROPERTIES: Parameter = Parameter::List(Value::Property);
const COUNT: Parameter = Parameter::Scalar(Value::Count);
const COUNTS: Parameter = Parameter::List(Value::Count);

struct Cmdlet {
    module: &'static str,
    name: &'static str,
    positional: &'static [Position],
    parameters: &'static [(&'static str, Parameter)],
    switches: &'static [&'static str],
    pipeline_input: bool,
}

type Signature = (
    &'static str,
    &'static [Position],
    &'static [(&'static str, Parameter)],
    &'static [&'static str],
);

// These names reserve the same positional slot, including named parameters
// belonging to an alternative parameter set.
type Position = (&'static [&'static str], Parameter);
const PATH_POSITION: Position = (&["path", "literalpath", "pspath"], PATH);
const FILTER_POSITION: Position = (&["filter"], TEXT);
const PROPERTY_POSITION: Position = (&["property"], PROPERTIES);
const ITEM_NAME_POSITION: Position = (&["name"], PROPERTIES);
const ENCODING: Parameter = Parameter::Scalar(Value::OneOf(&[
    "ascii",
    "bigendianunicode",
    "bigendianutf32",
    "default",
    "oem",
    "string",
    "unicode",
    "unknown",
    "utf7",
    "utf8",
    "utf32",
]));

const PATH_PARAMETERS: &[(&str, Parameter)] = &[
    ("path", PATH),
    ("literalpath", LITERAL_PATH),
    ("pspath", LITERAL_PATH),
];
const FILE_FILTERS: &[(&str, Parameter)] =
    &[("filter", TEXT), ("include", TEXTS), ("exclude", TEXTS)];

fn cmdlet(name: &str) -> Option<Cmdlet> {
    use Parameter::Scalar;
    use Value::OneOf;

    let (name, positional, parameters, switches): Signature =
        match name.to_ascii_lowercase().as_str() {
            "get-location" | "pwd" | "gl" => ("Get-Location", &[], &[], &[]),
            "get-childitem" | "gci" | "dir" | "ls" => (
                "Get-ChildItem",
                &[PATH_POSITION, FILTER_POSITION],
                &[("depth", COUNT)],
                &[
                    "force",
                    "name",
                    "recurse",
                    "file",
                    "directory",
                    "hidden",
                    "readonly",
                    "system",
                ],
            ),
            "get-item" | "gi" => ("Get-Item", &[PATH_POSITION], &[], &["force"]),
            "get-process" | "gps" | "ps" => (
                "Get-Process",
                &[(&["name", "id"], PROPERTIES)],
                &[("name", PROPERTIES), ("id", COUNTS)],
                &[],
            ),
            "get-service" | "gsv" => (
                "Get-Service",
                &[(&["name", "displayname"], TEXTS)],
                &[
                    ("name", TEXTS),
                    ("displayname", TEXTS),
                    ("include", TEXTS),
                    ("exclude", TEXTS),
                ],
                &["dependentservices", "requiredservices"],
            ),
            "get-itemproperty" | "gp" => (
                "Get-ItemProperty",
                &[PATH_POSITION, ITEM_NAME_POSITION],
                &[("name", PROPERTIES)],
                &["force"],
            ),
            "get-itempropertyvalue" | "gpv" => (
                "Get-ItemPropertyValue",
                &[PATH_POSITION, ITEM_NAME_POSITION],
                &[("name", PROPERTIES)],
                &[],
            ),
            "get-content" | "gc" | "cat" | "type" => (
                "Get-Content",
                &[PATH_POSITION],
                &[
                    ("totalcount", COUNT),
                    ("head", COUNT),
                    ("first", COUNT),
                    ("tail", COUNT),
                    ("last", COUNT),
                    ("readcount", COUNT),
                    (
                        "encoding",
                        Scalar(OneOf(&[
                            "ascii",
                            "bigendianunicode",
                            "byte",
                            "default",
                            "oem",
                            "string",
                            "unicode",
                            "unknown",
                            "utf7",
                            "utf8",
                            "utf32",
                        ])),
                    ),
                    ("delimiter", TEXT),
                ],
                &["raw", "force"],
            ),
            "test-path" => (
                "Test-Path",
                &[PATH_POSITION],
                &[("pathtype", Scalar(OneOf(&["any", "container", "leaf"])))],
                &["isvalid"],
            ),
            "resolve-path" | "rvpa" => ("Resolve-Path", &[PATH_POSITION], &[], &["relative"]),
            "convert-path" | "cvpa" => ("Convert-Path", &[PATH_POSITION], &[], &[]),
            "split-path" => (
                "Split-Path",
                &[(&["path", "literalpath", "pspath", "lp"], PATH)],
                &[("lp", LITERAL_PATH)],
                &[
                    "parent",
                    "leaf",
                    "qualifier",
                    "noqualifier",
                    "resolve",
                    "isabsolute",
                ],
            ),
            "get-filehash" => {
                return Some(Cmdlet {
                    module: "Microsoft.PowerShell.Utility",
                    name: "Get-FileHash",
                    positional: &[PATH_POSITION],
                    parameters: &[
                        ("path", PATH),
                        ("literalpath", LITERAL_PATH),
                        (
                            "algorithm",
                            Scalar(OneOf(&["sha1", "sha256", "sha384", "sha512", "md5"])),
                        ),
                    ],
                    switches: &[],
                    pipeline_input: false,
                });
            }
            "get-date" => {
                return Some(Cmdlet {
                    module: "Microsoft.PowerShell.Utility",
                    name: "Get-Date",
                    positional: &[(&["date"], TEXT)],
                    parameters: &[
                        ("date", TEXT),
                        ("format", TEXT),
                        ("uformat", TEXT),
                        ("displayhint", Scalar(OneOf(&["date", "time", "datetime"]))),
                    ],
                    switches: &[],
                    pipeline_input: false,
                });
            }
            other => return pipeline_cmdlet(other),
        };
    Some(Cmdlet {
        module: "Microsoft.PowerShell.Management",
        name,
        positional,
        parameters,
        switches,
        pipeline_input: false,
    })
}

fn resolve_cmdlet(word: &str) -> Option<Cmdlet> {
    let Some((module, name)) = word.split_once('\\') else {
        return cmdlet(word);
    };
    let cmdlet = cmdlet(name)?;
    (module.eq_ignore_ascii_case(cmdlet.module) && name.eq_ignore_ascii_case(cmdlet.name))
        .then_some(cmdlet)
}

fn pipeline_cmdlet(name: &str) -> Option<Cmdlet> {
    if matches!(name, "where-object" | "where" | "?") {
        const PROPERTY: Parameter = Parameter::Scalar(Value::Property);
        return Some(Cmdlet {
            module: "Microsoft.PowerShell.Core",
            name: "Where-Object",
            positional: &[(&["property"], PROPERTY), (&["value"], TEXT)],
            parameters: &[("property", PROPERTY), ("value", TEXT)],
            switches: &[
                "eq", "ne", "gt", "ge", "lt", "le", "like", "notlike", "match", "notmatch",
            ],
            pipeline_input: true,
        });
    }
    let (name, positional, parameters, switches): Signature = match name {
        "select-object" | "select" => (
            "Select-Object",
            &[PROPERTY_POSITION],
            &[
                ("property", PROPERTIES),
                ("excludeproperty", PROPERTIES),
                ("expandproperty", Parameter::Scalar(Value::Property)),
                ("first", COUNT),
                ("last", COUNT),
                ("skip", COUNT),
                ("index", COUNTS),
            ],
            &["unique", "wait"],
        ),
        "select-string" | "sls" => (
            "Select-String",
            &[
                (&["pattern"], TEXTS),
                (&["path", "literalpath", "inputobject"], PATH),
            ],
            &[
                ("pattern", TEXTS),
                ("path", PATH),
                ("literalpath", LITERAL_PATH),
                ("inputobject", TEXT),
                ("encoding", ENCODING),
                ("context", Parameter::Context),
                ("include", TEXTS),
                ("exclude", TEXTS),
            ],
            &[
                "simplematch",
                "casesensitive",
                "quiet",
                "list",
                "allmatches",
                "notmatch",
            ],
        ),
        "sort-object" | "sort" => (
            "Sort-Object",
            &[PROPERTY_POSITION],
            &[("property", PROPERTIES)],
            &["descending", "unique", "casesensitive"],
        ),
        "measure-object" | "measure" => (
            "Measure-Object",
            &[PROPERTY_POSITION],
            &[("property", PROPERTIES)],
            &[
                "average",
                "maximum",
                "minimum",
                "sum",
                "character",
                "line",
                "word",
                "ignorewhitespace",
            ],
        ),
        "group-object" | "group" => (
            "Group-Object",
            &[PROPERTY_POSITION],
            &[("property", PROPERTIES)],
            &["noelement", "ashashtable", "asstring", "casesensitive"],
        ),
        "convertfrom-json" => (
            "ConvertFrom-Json",
            &[(&["inputobject"], TEXT)],
            &[("inputobject", TEXT)],
            &[],
        ),
        "convertto-json" => (
            "ConvertTo-Json",
            &[(&["inputobject"], TEXT)],
            &[
                ("inputobject", TEXT),
                ("depth", Parameter::Scalar(Value::JsonDepth)),
            ],
            &["compress"],
        ),
        "format-list" | "fl" => (
            "Format-List",
            &[PROPERTY_POSITION],
            &[("property", PROPERTIES)],
            &["force"],
        ),
        "format-table" | "ft" => (
            "Format-Table",
            &[PROPERTY_POSITION],
            &[("property", PROPERTIES)],
            &["autosize", "force", "hidetableheaders", "wrap"],
        ),
        "out-string" => ("Out-String", &[], &[("width", COUNT)], &["stream"]),
        _ => return None,
    };
    Some(Cmdlet {
        module: "Microsoft.PowerShell.Utility",
        name,
        positional,
        parameters,
        switches,
        pipeline_input: true,
    })
}

impl Cmdlet {
    fn parameter(&self, name: &str) -> Option<Parameter> {
        if self.switches.contains(&name) {
            return Some(Parameter::Switch);
        }
        if name == "erroraction" || name == "ea" {
            return Some(Parameter::Scalar(Value::OneOf(&[
                "continue",
                "ignore",
                "silentlycontinue",
                "stop",
            ])));
        }
        self.parameters
            .iter()
            .find_map(|(candidate, value)| (name == *candidate).then_some(*value))
            .or_else(|| match self.name {
                "Resolve-Path" | "Convert-Path" | "Split-Path" => PATH_PARAMETERS
                    .iter()
                    .find_map(|(candidate, value)| (name == *candidate).then_some(*value)),
                "Get-ChildItem"
                | "Get-Content"
                | "Get-Item"
                | "Get-ItemProperty"
                | "Get-ItemPropertyValue"
                | "Test-Path" => PATH_PARAMETERS
                    .iter()
                    .chain(FILE_FILTERS)
                    .find_map(|(candidate, value)| (name == *candidate).then_some(*value)),
                _ => None,
            })
    }
}

fn consume_value<'tokens, 'source>(
    tokens: &'tokens [Token<'source>],
    value: Value,
) -> Option<&'tokens [Token<'source>]> {
    let (token, remaining) = tokens.split_first()?;
    if matches!(token, Token::Word(word) if word.starts_with('-')) || !value.accepts(token.value()?)
    {
        return None;
    }
    Some(remaining)
}

fn consume_parameter<'tokens, 'source>(
    mut tokens: &'tokens [Token<'source>],
    parameter: Parameter,
) -> Option<&'tokens [Token<'source>]> {
    match parameter {
        Parameter::Switch => {}
        Parameter::Scalar(value) => tokens = consume_value(tokens, value)?,
        Parameter::List(value) => {
            tokens = consume_value(tokens, value)?;
            while let Some((Token::Comma, rest)) = tokens.split_first() {
                tokens = consume_value(rest, value)?;
            }
        }
        Parameter::Context => {
            tokens = consume_value(tokens, Value::ContextLines)?;
            if let Some((Token::Comma, rest)) = tokens.split_first() {
                tokens = consume_value(rest, Value::ContextLines)?;
            }
        }
    }
    Some(tokens)
}

fn consume_arguments(cmdlet: &Cmdlet, mut tokens: &[Token<'_>]) -> Option<()> {
    let mut named = Vec::new();
    let mut positional = Vec::new();
    while let Some((first, rest)) = tokens.split_first() {
        if let Some(parameter) = first.parameter_name() {
            let name = parameter.to_ascii_lowercase();
            if named.contains(&name) {
                return None;
            }
            let parameter = cmdlet.parameter(&name)?;
            tokens = if matches!(first, Token::InlineParameter { .. })
                && matches!(parameter, Parameter::Switch)
            {
                let (Token::Boolean(_), remaining) = rest.split_first()? else {
                    return None;
                };
                remaining
            } else {
                consume_parameter(rest, parameter)?
            };
            named.push(name);
            continue;
        }
        first.value()?;
        let mut remaining = rest;
        while let Some((Token::Comma, rest)) = remaining.split_first() {
            let (value, tail) = rest.split_first()?;
            value.value()?;
            remaining = tail;
        }
        positional.push(&tokens[..tokens.len() - remaining.len()]);
        tokens = remaining;
    }

    // PowerShell binds all named parameters before positional ones, even when
    // the named spelling occurs after the positional argument in the source.
    let mut available = cmdlet
        .positional
        .iter()
        .filter(|(names, _)| !named.iter().any(|name| names.contains(&name.as_str())));
    for argument in positional {
        let (_, parameter) = available.next()?;
        if !consume_parameter(argument, *parameter)?.is_empty() {
            return None;
        }
    }
    Some(())
}

fn append_pipeline(result: &mut String, pipeline: &[Token<'_>]) -> Option<()> {
    for (index, stage) in pipeline
        .split(|token| matches!(token, Token::Pipe))
        .enumerate()
    {
        let (Token::Word(name), arguments) = stage.split_first()? else {
            return None;
        };
        let cmdlet = resolve_cmdlet(name)?;
        if index > 0 {
            if !cmdlet.pipeline_input {
                return None;
            }
            result.push_str(" | ");
        }
        consume_arguments(&cmdlet, arguments)?;
        result.push_str(cmdlet.module);
        result.push('\\');
        result.push_str(cmdlet.name);
        let mut attached = false;
        for token in arguments {
            match token {
                Token::Word(raw) | Token::Quoted(raw) | Token::Boolean(raw) => {
                    if !attached {
                        result.push(' ');
                    }
                    result.push_str(raw);
                    attached = false;
                }
                Token::InlineParameter { spelling, .. } => {
                    result.push(' ');
                    result.push_str(spelling);
                    attached = true;
                }
                Token::Comma => result.push(','),
                Token::Pipe | Token::StatementEnd => unreachable!(),
            }
        }
    }
    Some(())
}

pub(super) fn system_inspection_command(command: &str) -> Option<String> {
    let tokens = tokenize(command)?;
    let mut statements = tokens
        .split(|token| matches!(token, Token::StatementEnd))
        .filter(|statement| !statement.is_empty());
    let mut result = String::from("$env:PSModulePath = \"$PSHOME\\Modules\"; ");
    append_pipeline(&mut result, statements.next()?)?;
    for statement in statements {
        result.push_str("; ");
        append_pipeline(&mut result, statement)?;
    }
    // Leave room in CreateProcess's command line for Windows argument quoting
    // and the fixed shell wrapper after qualifying every cmdlet.
    (result.len() <= 15_000).then_some(result)
}
