// Parse replies once, then build only the DOM elements supported by the panel.
const replyMarkdown = markdownit({ html: false, linkify: true });
replyMarkdown.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });
replyMarkdown.validateLink = href => replyLinkTarget(href) !== null;
replyMarkdown.core.ruler.before("inline", "reply_tasks", ({ tokens }) => {
  for (let index = 2; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type !== "inline" || tokens[index - 1].type !== "paragraph_open" ||
        tokens[index - 2].type !== "list_item_open") continue;
    const task = /^\[([ xX])\][ \t\n]+/.exec(token.content);
    if (!task) continue;
    token.meta = { taskChecked: task[1] !== " " };
    token.content = token.content.slice(task[0].length);
  }
});

function replyElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function replyLinkTarget(href) {
  if (/^https?:\/\//i.test(href)) {
    try { return { web: new URL(href).href }; } catch { return null; }
  }

  if (/^file:/i.test(href)) {
    const file = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(href);
    if (!file) return null;
    href = file[1];
  }
  const location = /(?:#L([1-9]\d*)|:([1-9]\d*)(?::[1-9]\d*)?)$/i.exec(href);
  const line = location?.[1] || location?.[2];
  let path;
  try { path = decodeURIComponent(location ? href.slice(0, location.index) : href); }
  catch { return null; }
  if (/[\x00-\x1f\x7f]/.test(path)) return null;

  const windows = /^\/?[a-z]:[\\/]/i.test(path);
  if (windows) path = path.replace(/^\//, "").replaceAll("\\", "/");
  else if (!path.startsWith("/") || /^\/[\\/]/.test(path)) return null;
  const parts = (windows ? path : path.slice(1)).split("/");
  const encoded = "file:///" + parts.map((part, index) =>
    windows && index === 0 ? part : encodeURIComponent(part)).join("/");
  const url = new URL(encoded);
  // Dot segments can expose a network path that was not at the start of the input.
  if (/^\/[\\/]/.test(decodeURIComponent(url.pathname))) return null;
  if (line) url.hash = "L" + line;
  return { path, line, uri: url.href };
}

function isReplyDiff(text) {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === 10) start++;
  while (end > start && text.charCodeAt(end - 1) === 10) end--;
  if (start === end) return false;
  if (!text.startsWith("diff --git ", start) && !text.startsWith("--- ", start)) return false;
  const lines = text.slice(start, end).split("\n");
  let index = 0;
  while (index < lines.length) {
    if (lines[index].startsWith("diff --git ")) {
      index++;
      while (/^(?:index |(?:new|deleted) file mode |(?:old|new) mode |similarity index |rename (?:from|to) )/.test(lines[index])) index++;
    }
    if (!lines[index]?.startsWith("--- ") || !lines[index + 1]?.startsWith("+++ ")) return false;
    index += 2;
    const firstHunk = index;
    let hunk;
    while ((hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: |$)/.exec(lines[index]))) {
      index++;
      let before = Number(hunk[1] ?? 1);
      let after = Number(hunk[2] ?? 1);
      while (before > 0 || after > 0) {
        const prefix = lines[index++]?.[0];
        if (prefix !== "+" && prefix !== "-" && prefix !== " ") return false;
        if (prefix !== "+") before--;
        if (prefix !== "-") after--;
        if (before < 0 || after < 0) return false;
        if (lines[index] === "\\ No newline at end of file") index++;
      }
    }
    if (index === firstHunk) return false;
  }
  return true;
}

function replyFormat(text, streaming) {
  if (!streaming) {
    if (/^\s*[[{]/.test(text)) {
      try {
        JSON.parse(text);
        return { kind: "json" };
      } catch { /* Incomplete or mixed JSON can still be Markdown. */ }
    }
    if (isReplyDiff(text)) return { kind: "diff" };
  }
  const tokens = replyMarkdown.parse(text, {});
  const markup = tokens.some(token => token.tag !== "p" && token.type !== "inline" ||
    token.children?.some(inline => inline.type !== "text" && inline.type !== "softbreak"));
  return { kind: streaming || markup ? "markdown" : "plain", tokens };
}

async function writeReplyClipboard(text) {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* The host may block clipboard access in the iframe. */ }
  }
  const focus = document.activeElement;
  const selection = replyElement("textarea", "md-copy-source", text);
  selection.readOnly = true;
  selection.tabIndex = -1;
  document.body.append(selection);
  selection.select();
  try { return document.execCommand("copy"); }
  finally {
    selection.remove();
    focus?.focus({ preventScroll: true });
  }
}

function replyCopyButton(text, label) {
  const button = replyElement("button", "md-copy", "复制");
  button.type = "button";
  button.setAttribute("aria-label", label);
  let timer;
  async function copy() {
    let copied;
    try { copied = await writeReplyClipboard(text); }
    catch { copied = false; }
    button.textContent = copied ? "已复制" : "复制失败";
    button.setAttribute("aria-label", button.textContent);
    clearTimeout(timer);
    timer = setTimeout(() => {
      button.textContent = "复制";
      button.setAttribute("aria-label", label);
    }, 1800);
  }
  button.addEventListener("click", copy);
  return { button, copy };
}

function replyLink(href, label, actions) {
  const target = replyLinkTarget(href);
  const container = replyElement("span", "md-link");
  const link = replyElement(target.web ? "a" : "button", "md-link-action");
  const status = replyElement("span", "md-link-status");
  status.setAttribute("role", "status");
  container.append(link);
  if (target.web) {
    link.href = target.web;
    link.append(label);
    link.addEventListener("click", async event => {
      event.preventDefault();
      try {
        const opened = await actions.openLink(target.web);
        status.textContent = !opened || opened.isError ? "无法打开链接" : "";
      } catch { status.textContent = "无法打开链接"; }
    });
    link.addEventListener("auxclick", event => event.preventDefault());
  } else {
    link.type = "button";
    link.title = target.path;
    const name = target.path.split("/").pop() || target.path;
    const visible = label.textContent;
    if (/^(?:file:\/\/|\/|[a-z]:[\\/])/i.test(visible)) link.textContent = name;
    else link.append(label);
    if (target.line && !link.textContent.endsWith(":" + target.line) && !link.textContent.endsWith("#L" + target.line)) {
      link.append(replyElement("span", "md-file-line", "L" + target.line));
    }
    const { button, copy } = replyCopyButton(target.path, "复制 " + name + " 路径");
    container.append(button);
    link.addEventListener("click", async () => {
      try {
        status.textContent = "";
        if (await actions.openFile(target.uri) === false) await copy();
      } catch { status.textContent = "无法打开文件"; }
    });
  }
  container.append(status);
  return container;
}

function appendReplyCode(parent, text, language) {
  const block = replyElement("div", "md-code-block");
  const toolbar = replyElement("div", "md-code-toolbar");
  const { button } = replyCopyButton(text, "复制代码");
  toolbar.append(replyElement("span", "", language || "代码"), button);
  const pre = replyElement("pre");
  pre.tabIndex = 0;
  pre.setAttribute("aria-label", language || "代码");
  const code = replyElement("code");
  if (language === "diff" || language === "patch") {
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      const color = /^(?:diff --git |index |@@)/.test(line) ? "md-code-key" :
        line.startsWith("+") ? "md-code-add" : line.startsWith("-") ? "md-code-remove" : "";
      code.append(replyElement("span", color, line + (index < lines.length - 1 ? "\n" : "")));
    }
  } else if (language === "json") {
    let end = 0;
    for (const match of text.matchAll(/("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)|(true|false|null)/gi)) {
      if (match.index > end) code.append(replyElement("span", "", text.slice(end, match.index)));
      const value = match[1] || match[0];
      const color = match[2] ? "md-code-key" : match[1] ? "md-code-string" : "md-code-literal";
      code.append(replyElement("span", color, value));
      if (match[2]) code.append(replyElement("span", "", match[2]));
      end = match.index + match[0].length;
    }
    if (end < text.length) code.append(replyElement("span", "", text.slice(end)));
  } else {
    code.textContent = text;
  }
  pre.append(code);
  block.append(toolbar, pre);
  parent.append(block);
}

const replyInlineTags = new Set(["em", "strong", "s"]);
const replyBlockTags = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote",
  "ol", "ul", "li", "table", "thead", "tbody", "tr", "th", "td"]);

function appendReplyInline(root, tokens, actions) {
  const stack = [root];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const parent = stack.at(-1);
    if (token.type === "text" || token.type === "image") {
      parent.append(replyElement("span", "", token.content));
    } else if (token.type === "softbreak" || token.type === "hardbreak") {
      parent.append(replyElement("br"));
    } else if (token.type === "code_inline") {
      parent.append(replyElement("code", "", token.content));
    } else if (token.type === "link_open" && actions) {
      let end = index + 1;
      while (tokens[end].type !== "link_close" || tokens[end].level !== token.level) end++;
      const label = document.createDocumentFragment();
      appendReplyInline(label, tokens.slice(index + 1, end), null);
      parent.append(replyLink(token.attrGet("href"), label, actions));
      index = end;
    } else if (replyInlineTags.has(token.tag)) {
      if (token.nesting < 0) stack.pop();
      else {
        const element = replyElement(token.tag);
        parent.append(element);
        stack.push(element);
      }
    }
  }
}

function appendReplyMarkdown(root, tokens, actions) {
  const stack = [root];
  for (const token of tokens) {
    if (token.hidden) continue;
    const parent = stack.at(-1);
    if (token.type === "inline") {
      if (token.meta?.taskChecked !== undefined) {
        const box = replyElement("input", "md-task-box");
        box.type = "checkbox";
        box.disabled = true;
        box.checked = token.meta.taskChecked;
        box.setAttribute("aria-label", box.checked ? "已完成" : "未完成");
        parent.closest("li").classList.add("md-task");
        parent.append(box);
      }
      appendReplyInline(parent, token.children, actions);
    } else if (token.type === "fence" || token.type === "code_block") {
      appendReplyCode(parent, token.content, token.info.trim().split(/\s/, 1)[0].toLowerCase());
    } else if (token.type === "hr") {
      parent.append(replyElement("hr"));
    } else if (replyBlockTags.has(token.tag)) {
      if (token.nesting < 0) stack.pop();
      else {
        const element = replyElement(token.tag);
        if (token.tag === "table") {
          const scroller = replyElement("div", "md-table-scroll");
          scroller.tabIndex = 0;
          scroller.setAttribute("role", "region");
          scroller.setAttribute("aria-label", "表格");
          scroller.append(element);
          parent.append(scroller);
        } else {
          if (token.tag === "ol" && token.attrGet("start") !== null) element.start = Number(token.attrGet("start"));
          if (token.tag === "th") element.scope = "col";
          const alignment = /^text-align:(left|center|right)$/.exec(token.attrGet("style"));
          if (alignment) element.className = "md-align-" + alignment[1];
          parent.append(element);
        }
        stack.push(element);
      }
    }
  }
}

function renderReply(text, actions, streaming = false) {
  text = String(text ?? "").replace(/\r\n?/g, "\n");
  const { kind, tokens } = replyFormat(text, streaming);
  const content = document.createDocumentFragment();
  if (kind === "markdown") appendReplyMarkdown(content, tokens, actions);
  else if (kind === "plain") content.append(replyElement("div", "md-plain", text));
  else appendReplyCode(content, text, kind);
  return content;
}
