// Zero-dependency strict RFC 1.0 (+ TOML 1.1 multiline/trailing-comma inline tables,
// \xXX / \e escapes, and optional-seconds times) TOML parser.
// Always constructs prototype-free objects (Object.create(null)) and fails closed on
// malformed syntax, duplicate keys, invalid escapes/control chars, nesting overflow, or table redefinitions.

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/;
const TIME_RE = /^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
const MAX_NESTING_DEPTH = 64;

function fail(message, pos) {
  throw new SyntaxError(`TOML parse error at offset ${pos}: ${message}`);
}

function isHorizontalWs(ch) {
  return ch === " " || ch === "\t";
}

function validateText(raw) {
  if (typeof raw !== "string") fail("Input must be a string", 0);
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0d) {
      if (text.charCodeAt(i + 1) !== 0x0a) fail("Bare carriage return is not allowed", i);
      continue;
    }
    if (code === 0x09 || code === 0x0a) continue;
    if (code < 0x20 || code === 0x7f) fail(`Illegal control character 0x${code.toString(16)}`, i);
  }
  return text;
}

function makeTable(kind) {
  return {
    kind,
    value: Object.create(null),
    children: Object.create(null),
    definedExplicitly: false,
    definedByDottedKey: false,
    createdByHeader: false,
    inlineSealed: false,
  };
}

export function parseToml(raw) {
  const src = validateText(raw);
  const len = src.length;
  let pos = 0;

  const root = makeTable("table");
  root.definedExplicitly = true;
  let currentTable = root;
  let nestingDepth = 0;

  function peek(offset = 0) {
    return pos + offset < len ? src[pos + offset] : "";
  }

  function skipWs() {
    while (pos < len && isHorizontalWs(src[pos])) pos++;
  }

  function skipComment() {
    if (peek() === "#") {
      pos++;
      while (pos < len && src[pos] !== "\n" && src[pos] !== "\r") pos++;
    }
  }

  function skipLineBreak() {
    if (peek() === "\r" && peek(1) === "\n") { pos += 2; return true; }
    if (peek() === "\n") { pos += 1; return true; }
    return false;
  }

  function skipWsAndNewlines() {
    while (pos < len) {
      skipWs();
      skipComment();
      if (!skipLineBreak()) break;
    }
  }

  function expectLineEnd() {
    skipWs();
    skipComment();
    if (pos < len && !skipLineBreak()) {
      fail(`Unexpected token ${JSON.stringify(peek())}`, pos);
    }
  }

  function parseHexEscape(digits, allowSurrogate = false) {
    const start = pos;
    if (pos + digits > len) fail("Incomplete hex escape", start);
    const hex = src.slice(pos, pos + digits);
    if (!/^[0-9A-Fa-f]+$/.test(hex)) fail(`Invalid hex escape ${JSON.stringify(hex)}`, start);
    pos += digits;
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff || (!allowSurrogate && cp >= 0xd800 && cp <= 0xdfff)) {
      fail(`Invalid Unicode scalar value U+${hex}`, start);
    }
    return String.fromCodePoint(cp);
  }

  function parseEscape(multiline) {
    const esc = peek();
    if (!esc) fail("Unterminated escape sequence", pos);
    pos++;
    switch (esc) {
      case "b": return "\b";
      case "t": return "\t";
      case "n": return "\n";
      case "f": return "\f";
      case "r": return "\r";
      case "e": return "\x1b";
      case '"': return '"';
      case "\\": return "\\";
      case "x": return parseHexEscape(2);
      case "u": return parseHexEscape(4);
      case "U": return parseHexEscape(8);
      default:
        if (multiline && (isHorizontalWs(esc) || esc === "\n" || esc === "\r")) {
          // Line-ending backslash: trim whitespace and newlines
          if (esc === "\r" && peek() === "\n") pos++;
          else if (isHorizontalWs(esc)) {
            skipWs();
            if (!skipLineBreak()) fail("Invalid line-ending backslash escape", pos);
          }
          while (pos < len && (isHorizontalWs(src[pos]) || src[pos] === "\n" || src[pos] === "\r")) pos++;
          return "";
        }
        fail(`Invalid escape \\${esc}`, pos - 1);
    }
  }

  function parseBasicString(allowMultiline) {
    const start = pos;
    if (allowMultiline && src.startsWith('"""', pos)) {
      pos += 3;
      skipLineBreak();
      let out = "";
      while (pos < len) {
        if (src[pos] === '"') {
          let quotes = 0;
          while (pos + quotes < len && src[pos + quotes] === '"') quotes++;
          if (quotes >= 3) {
            if (quotes > 5) fail("Too many consecutive quotes in multiline basic string", pos);
            out += '"'.repeat(quotes - 3);
            pos += quotes;
            return out;
          }
          out += '"'.repeat(quotes);
          pos += quotes;
          continue;
        }
        if (src[pos] === "\\") {
          pos++;
          out += parseEscape(true);
          continue;
        }
        if (src[pos] === "\r" && peek(1) === "\n") {
          out += "\n";
          pos += 2;
          continue;
        }
        out += src[pos++];
      }
      fail("Unterminated multiline basic string", start);
    }
    pos++; // skip opening "
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === '"') { pos++; return out; }
      if (ch === "\n" || ch === "\r") fail("Unescaped newline in basic string", pos);
      if (ch === "\\") {
        pos++;
        out += parseEscape(false);
        continue;
      }
      out += src[pos++];
    }
    fail("Unterminated basic string", start);
  }

  function parseLiteralString(allowMultiline) {
    const start = pos;
    if (allowMultiline && src.startsWith("'''", pos)) {
      pos += 3;
      skipLineBreak();
      let out = "";
      while (pos < len) {
        if (src[pos] === "'") {
          let quotes = 0;
          while (pos + quotes < len && src[pos + quotes] === "'") quotes++;
          if (quotes >= 3) {
            if (quotes > 5) fail("Too many consecutive quotes in multiline literal string", pos);
            out += "'".repeat(quotes - 3);
            pos += quotes;
            return out;
          }
          out += "'".repeat(quotes);
          pos += quotes;
          continue;
        }
        if (src[pos] === "\r" && peek(1) === "\n") {
          out += "\n";
          pos += 2;
          continue;
        }
        out += src[pos++];
      }
      fail("Unterminated multiline literal string", start);
    }
    pos++; // skip opening '
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === "'") { pos++; return out; }
      if (ch === "\n" || ch === "\r") fail("Newline in literal string", pos);
      out += src[pos++];
    }
    fail("Unterminated literal string", start);
  }

  function parseSimpleKey() {
    skipWs();
    const ch = peek();
    if (ch === '"') {
      if (src.startsWith('"""', pos)) fail("Multiline string cannot be used as key", pos);
      return parseBasicString(false);
    }
    if (ch === "'") {
      if (src.startsWith("'''", pos)) fail("Multiline literal string cannot be used as key", pos);
      return parseLiteralString(false);
    }
    const start = pos;
    while (pos < len && /[A-Za-z0-9_-]/.test(src[pos])) pos++;
    const key = src.slice(start, pos);
    if (!key || !BARE_KEY_RE.test(key)) fail("Expected key", start);
    return key;
  }

  function parseDottedKey() {
    const parts = [parseSimpleKey()];
    while (true) {
      skipWs();
      if (peek() !== ".") break;
      pos++;
      parts.push(parseSimpleKey());
    }
    return parts;
  }

  function navigateTable(base, parts, { forHeader = false, forArrayHeader = false, byDottedKey = false } = {}) {
    let node = base;
    for (let i = 0; i < parts.length; i++) {
      const key = parts[i];
      const isLast = i === parts.length - 1;
      if (node.inlineSealed) fail(`Cannot extend sealed inline table with ${JSON.stringify(key)}`, pos);
      const existing = node.children[key];
      if (!existing) {
        if (forArrayHeader && isLast) {
          const item = makeTable("table");
          item.definedExplicitly = true;
          const arrNode = { kind: "array_table", items: [item], value: [item.value] };
          node.children[key] = arrNode;
          node.value[key] = arrNode.value;
          return item;
        }
        const child = makeTable("table");
        if (forHeader && isLast) child.definedExplicitly = true;
        if (forHeader || forArrayHeader) child.createdByHeader = true;
        if (byDottedKey) child.definedByDottedKey = true;
        node.children[key] = child;
        node.value[key] = child.value;
        node = child;
        continue;
      }
      if (existing.kind === "value") {
        fail(`Key ${JSON.stringify(key)} was already defined as a value`, pos);
      }
      if (existing.kind === "array_table") {
        if (forArrayHeader && isLast) {
          const item = makeTable("table");
          item.definedExplicitly = true;
          existing.items.push(item);
          existing.value.push(item.value);
          return item;
        }
        if (forHeader && isLast) {
          fail(`Cannot redefine array of tables ${JSON.stringify(key)} as table`, pos);
        }
        node = existing.items[existing.items.length - 1];
        continue;
      }
      // existing.kind === "table"
      if (forArrayHeader && isLast) {
        fail(`Cannot redefine table ${JSON.stringify(key)} as array of tables`, pos);
      }
      if (forHeader && isLast) {
        if (existing.definedExplicitly || existing.definedByDottedKey || existing.inlineSealed) {
          fail(`Duplicate table definition for ${JSON.stringify(key)}`, pos);
        }
        existing.definedExplicitly = true;
      }
      if (byDottedKey) {
        if (existing.definedExplicitly && !existing.definedByDottedKey) {
          // Dotted keys inside a table may not reopen an already explicitly-defined subtable
          fail(`Cannot add dotted keys to explicitly defined table ${JSON.stringify(key)}`, pos);
        }
        if (existing.createdByHeader) {
          // Match RFC 1.0 / toml-rs: cannot add dotted keys into a super-table created by a prior [table] header
          fail(`Cannot add dotted keys to header-defined super-table ${JSON.stringify(key)}`, pos);
        }
        existing.definedByDottedKey = true;
      }
      if (!isLast && existing.inlineSealed) {
        fail(`Cannot navigate into sealed inline table ${JSON.stringify(key)}`, pos);
      }
      node = existing;
    }
    return node;
  }

  function assignValue(base, parts, valNode) {
    const parent = parts.length > 1 ? navigateTable(base, parts.slice(0, -1), { byDottedKey: true }) : base;
    if (parent.inlineSealed) fail("Cannot modify sealed inline table", pos);
    const leaf = parts[parts.length - 1];
    if (parent.children[leaf] !== undefined) {
      fail(`Duplicate key ${JSON.stringify(leaf)}`, pos);
    }
    parent.children[leaf] = valNode;
    parent.value[leaf] = valNode.value;
  }

  function parseArray() {
    if (++nestingDepth > MAX_NESTING_DEPTH) fail("Maximum nesting depth exceeded", pos);
    pos++; // skip [
    const out = [];
    try {
      while (true) {
        skipWsAndNewlines();
        if (peek() === "]") { pos++; return { kind: "value", value: out }; }
        const item = parseValue();
        out.push(item.value);
        skipWsAndNewlines();
        if (peek() === ",") { pos++; continue; }
        if (peek() === "]") { pos++; return { kind: "value", value: out }; }
        fail(`Expected ',' or ']' in array`, pos);
      }
    } finally {
      nestingDepth--;
    }
  }

  function parseInlineTable() {
    if (++nestingDepth > MAX_NESTING_DEPTH) fail("Maximum nesting depth exceeded", pos);
    pos++; // skip {
    const tbl = makeTable("table");
    tbl.definedExplicitly = true;
    try {
      while (true) {
        skipWsAndNewlines();
        if (peek() === "}") { pos++; tbl.inlineSealed = true; return tbl; }
        const keyParts = parseDottedKey();
        skipWs();
        if (peek() !== "=") fail("Expected '=' in inline table", pos);
        pos++;
        skipWs();
        const valNode = parseValue();
        assignValue(tbl, keyParts, valNode);
        skipWsAndNewlines();
        if (peek() === ",") { pos++; continue; }
        if (peek() === "}") { pos++; tbl.inlineSealed = true; return tbl; }
        fail("Expected ',' or '}' in inline table", pos);
      }
    } finally {
      nestingDepth--;
    }
  }

  function parseScalar() {
    const start = pos;
    while (pos < len && !isHorizontalWs(src[pos]) && !"\r\n,#]}".includes(src[pos])) pos++;
    // Handle RFC 3339 date-time with space separator (e.g. 2026-01-01 12:00:00Z)
    let token = src.slice(start, pos);
    if (/^\d{4}-\d{2}-\d{2}$/.test(token) && peek() === " " && /^\d{2}:\d{2}/.test(src.slice(pos + 1, pos + 6))) {
      pos++; // consume space
      while (pos < len && !isHorizontalWs(src[pos]) && !"\r\n,#]}".includes(src[pos])) pos++;
      token = src.slice(start, pos);
    }
    if (!token) fail("Expected value", start);
    if (token === "true") return { kind: "value", value: true };
    if (token === "false") return { kind: "value", value: false };
    if (DATE_TIME_RE.test(token) || TIME_RE.test(token)) return { kind: "value", value: token };
    if (/^[+-]?(?:inf|nan)$/.test(token)) {
      const v = token.endsWith("nan") ? Number.NaN : (token.startsWith("-") ? -Infinity : Infinity);
      return { kind: "value", value: v };
    }
    if (/^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/.test(token)) return { kind: "value", value: parseInt(token.slice(2).replace(/_/g, ""), 16) };
    if (/^0o[0-7](?:_?[0-7])*$/.test(token)) return { kind: "value", value: parseInt(token.slice(2).replace(/_/g, ""), 8) };
    if (/^0b[01](?:_?[01])*$/.test(token)) return { kind: "value", value: parseInt(token.slice(2).replace(/_/g, ""), 2) };
    if (/^[+-]?(?:0|[1-9](?:_?\d)*)$/.test(token)) return { kind: "value", value: Number(token.replace(/_/g, "")) };
    if (/^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/.test(token) && (token.includes(".") || /[eE]/.test(token))) {
      return { kind: "value", value: Number(token.replace(/_/g, "")) };
    }
    fail(`Invalid scalar token ${JSON.stringify(token)}`, start);
  }

  function parseValue() {
    skipWs();
    const ch = peek();
    if (!ch) fail("Unexpected end of input while expecting value", pos);
    if (ch === '"') return { kind: "value", value: parseBasicString(true) };
    if (ch === "'") return { kind: "value", value: parseLiteralString(true) };
    if (ch === "[") return parseArray();
    if (ch === "{") return parseInlineTable();
    return parseScalar();
  }

  while (pos < len) {
    skipWsAndNewlines();
    if (pos >= len) break;
    if (peek() === "[") {
      const isArray = peek(1) === "[";
      pos += isArray ? 2 : 1;
      const parts = parseDottedKey();
      skipWs();
      if (isArray) {
        if (peek() !== "]" || peek(1) !== "]") fail("Expected ']]' to close array of tables", pos);
        pos += 2;
      } else {
        if (peek() !== "]") fail("Expected ']' to close table header", pos);
        pos += 1;
      }
      expectLineEnd();
      currentTable = navigateTable(root, parts, { forHeader: !isArray, forArrayHeader: isArray });
      continue;
    }
    const keyParts = parseDottedKey();
    skipWs();
    if (peek() !== "=") fail("Expected '=' after key", pos);
    pos++;
    const valNode = parseValue();
    assignValue(currentTable, keyParts, valNode);
    expectLineEnd();
  }

  return root.value;
}
