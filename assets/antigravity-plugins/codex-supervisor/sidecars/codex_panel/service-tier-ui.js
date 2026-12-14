(() => {
  function canonical(id, model) {
    if (!id) return "";
    if (/^(default|standard)$/i.test(id)) return "default";
    const choices = model?.serviceTiers || [];
    if (choices.some(t => t.id === id)) return id;
    if (!/^(fast|priority)$/i.test(id)) return id;
    const folded = id.toLowerCase();
    return choices.find(t => t.id.toLowerCase() === folded)?.id ||
      choices.find(t => t.id.toLowerCase() === (folded === "fast" ? "priority" : "fast"))?.id || id;
  }

  function label(id, model) {
    if (!id) return "未确认";
    const value = canonical(id, model);
    if (value === "default") return "标准";
    return model?.serviceTiers?.find(t => t.id === value)?.name || (["priority", "fast"].includes(value) ? "Fast" : id);
  }

  function unsupported(id, model) {
    const value = canonical(id, model);
    return Boolean(value && value !== "default" && model?.serviceTiersKnown &&
      !model.serviceTiers.some(t => t.id === value));
  }

  function confirmed(selection) {
    return selection?.serviceTier && selection.serviceTier !== "default" ?
      selection.serviceTierName || label(selection.serviceTier) : "";
  }

  globalThis.codexServiceTier = { canonical, label, unsupported, confirmed };
})();
