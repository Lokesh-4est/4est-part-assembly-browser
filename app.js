const PROPERTY_NAMES = {
  assembly: "Assembly/Cast unit Mark",
  part: "Part Position",
  uniqueId: "Unique ID"
};

let API = null;
let pendingBridgeDrawingNo = "";
let lastBridgeDrawingNo = "";
let activeColourPopover = null;
const GROUP_COLOUR_STORAGE_KEY = "4est-parts-browser:visible-group-colours";

const state = {
  activeTab: "assembly",
  assemblies: [],
  parts: [],
  uniqueIds: [],
  modelObjects: [],
  partialMatches: [],
  tagMarkupIds: [],
  expandedGroups: { assembly: new Set(), part: new Set(), uniqueId: new Set() },
  expandedPartialGroups: new Set(),
  coloredGroups: { assembly: new Map(), part: new Map(), uniqueId: new Map() },
  visibleGroupColourSelectors: loadVisibleGroupColourSelectors()
};

function loadVisibleGroupColourSelectors() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(GROUP_COLOUR_STORAGE_KEY) || "[]");
    return Array.isArray(saved) ? saved.filter((group) =>
      typeof group?.name === "string" &&
      Array.isArray(group?.selector?.modelObjectIds)
    ) : [];
  } catch {
    return [];
  }
}

function saveVisibleGroupColourSelectors() {
  try {
    if (state.visibleGroupColourSelectors.length) {
      sessionStorage.setItem(GROUP_COLOUR_STORAGE_KEY, JSON.stringify(state.visibleGroupColourSelectors));
    } else {
      sessionStorage.removeItem(GROUP_COLOUR_STORAGE_KEY);
    }
  } catch {
    // The in-memory toggle still works if browser storage is unavailable.
  }
}

function el(id) { return document.getElementById(id); }
function normalize(value) { return String(value ?? "").trim().toLowerCase(); }
function display(value) { return String(value ?? "").trim(); }
function naturalCompare(a, b) { return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }); }

function log(label, data) {
  const box = el("debugLog");
  if (!box) return;
  const details = data === undefined ? "" : `\n${JSON.stringify(data, null, 2)}`;
  box.textContent = `[${new Date().toLocaleTimeString()}] ${label}${details}\n\n${box.textContent}`;
}

function setConnectionBanner(text, kind = "muted") {
  const banner = el("connectionBanner");
  banner.textContent = text;
  banner.className = `banner ${kind}`;
  if (kind === "ok") setTimeout(() => banner.classList.add("fade"), 2000);
}

function setResult(message = "", kind = "") {
  const target = el("status");
  target.textContent = message;
  target.className = `result ${kind}`;
}

function uniqueIds(values) {
  return [...new Set(values.map(Number).filter(Number.isFinite))];
}

function flattenRuntimeIds(items) {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    if (typeof item === "number") return [item];
    if (!item || typeof item !== "object") return [];
    return [item.runtimeId, item.id, ...flattenRuntimeIds(item.children)].filter(Boolean);
  });
}

async function getSelectedModelObjectIds() {
  const selection = await API.viewer.getSelection();
  return (selection || []).map((model) => ({
    modelId: model.modelId,
    objectRuntimeIds: uniqueIds(model.objectRuntimeIds || [])
  })).filter((model) => model.modelId && model.objectRuntimeIds.length);
}

async function getAllModelObjectIds() {
  try {
    const objects = await API.viewer.getObjects({});
    const result = (objects || []).map((model) => ({
      modelId: model.modelId,
      objectRuntimeIds: uniqueIds([...(model.objectRuntimeIds || []), ...flattenRuntimeIds(model.objects)])
    })).filter((model) => model.modelId && model.objectRuntimeIds.length);
    if (result.length) return result;
  } catch (error) { log("Full-model getObjects({}) failed", error.message); }

  try {
    const models = await API.viewer.getModels();
    const result = [];
    for (const model of models || []) {
      try {
        const hierarchy = await API.viewer.getHierarchyChildren(model.id, [], undefined, true);
        const ids = uniqueIds(flattenRuntimeIds(hierarchy));
        if (ids.length) result.push({ modelId: model.id, objectRuntimeIds: ids });
      } catch (error) { log(`Hierarchy read failed for ${model.id}`, error.message); }
    }
    if (result.length) return result;
  } catch (error) { log("getModels() failed", error.message); }

  try {
    return await getSelectedModelObjectIds();
  } catch (error) { log("getSelection() fallback failed", error.message); return []; }
}

// Keep sums in paise so repeated additions do not accumulate rounding errors.
const costFormat = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2, trailingZeroDisplay: "stripIfInteger" });
function costInPaise(raw) {
  const text = display(raw).replace(/^(?:₹|INR|Rs\.?)\s*/i, "");
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ""] = text.replace(/,/g, "").split(".");
  const amount = Math.abs(Number(whole)) * 100 + Number(fraction.padEnd(2, "0").slice(0, 2))
    + (Number(fraction[2]) >= 5 ? 1 : 0);
  return Number.isSafeInteger(amount) ? (text.startsWith("-") ? -amount : amount) : null;
}

function mapPropertyValues(object, modelId, maps) {
  const entry = { modelId, objectRuntimeId: object.id, cost: null, uid: "", assembly: false };
  const prices = new Set();
  let hasMark = false, hasPart = false;
  let assemblyClass = normalize(object.class) === "ifcelementassembly";
  for (const propertySet of object.properties || []) {
    const properties = propertySet.properties || [];
    const costSet = normalize(propertySet.name) === "uda_cost";
    for (const property of properties) {
      const value = display(property.value);
      if (!value) continue;
      const name = normalize(property.name);
      if (name === "uda_cost" || (costSet && (properties.length === 1 || name === "cost" || name === "value"))) {
        prices.add(costInPaise(value));
      }
      if (value.toUpperCase() === "IFCELEMENTASSEMBLY") assemblyClass = true;
      const key = property.name === PROPERTY_NAMES.assembly ? "assembly" :
        property.name === PROPERTY_NAMES.part ? "part" :
        property.name === PROPERTY_NAMES.uniqueId ? "uniqueId" : null;
      if (!key) continue;
      if (!maps[key].has(value)) maps[key].set(value, []);
      if (key === "uniqueId") entry.uid = value;
      if (key === "assembly") hasMark = true;
      if (key === "part") hasPart = true;
      maps[key].get(value).push(entry);
    }
  }
  entry.assembly = assemblyClass || (hasMark && !hasPart);
  if (prices.size === 1) entry.cost = prices.values().next().value;
}

function uniqueIdCost(entries) {
  // Prefer the assembly's own price. Repeated copies on children count once.
  const priced = entries.filter(entry => entry.cost !== null);
  const roots = priced.filter(entry => entry.assembly);
  const prices = new Set((roots.length ? roots : priced).map(entry => entry.cost));
  return prices.size === 1 ? prices.values().next().value : null;
}

function sumCosts(values) {
  let total = 0, known = 0, missing = 0;
  for (const value of values) {
    if (value === null) { missing++; continue; }
    total += value;
    known++;
  }
  return { cost: known ? total : null, missing };
}

function assignBrowserCosts() {
  const byUid = new Map();
  for (const item of state.uniqueIds) {
    item.cost = uniqueIdCost(item.entries);
    item.missing = item.cost === null ? 1 : 0;
    byUid.set(item.value, item.cost);
  }
  for (const items of [state.assemblies, state.parts]) {
    for (const item of items) {
      const prices = new Map();
      for (const entry of item.entries) {
        if (items === state.assemblies && entry.uid) {
          prices.set("uid:" + entry.uid, byUid.get(entry.uid));
        } else {
          prices.set(`object:${entry.modelId}:${entry.objectRuntimeId}`, entry.cost);
        }
      }
      Object.assign(item, sumCosts(prices.values()));
    }
  }
}

function setModelReadStatus(kind, message) {
  const status = el("loadingState");
  status.dataset.state = kind;
  el("loadingIcon").textContent = { reading: "", complete: "\u2713", warning: "!", error: "!" }[kind];
  el("loadingText").textContent = message;
  status.hidden = false;
}

async function refreshModel(useSelection = false) {
  const refreshButton = el("refreshButton");
  if (!API || refreshButton.disabled) return;
  refreshButton.disabled = true;
  el("exportButton").disabled = true;
  el("emptyState").hidden = true;
  setModelReadStatus("reading", useSelection ? "Checking viewer selection…" : "Reading complete model…");
  setResult();
  clearPartialResults();

  try {
    let modelObjects = [];
    if (useSelection) {
      try { modelObjects = await getSelectedModelObjectIds(); }
      catch (error) { log("Selection read failed; refreshing complete model", error.message); }
    }
    const selectedOnly = modelObjects.length > 0;
    const scope = selectedOnly ? "selected objects" : "complete model";
    setModelReadStatus("reading", `Reading ${scope}…`);
    if (!selectedOnly) modelObjects = await getAllModelObjectIds();

    const total = modelObjects.reduce((sum, model) => sum + model.objectRuntimeIds.length, 0);
    const maps = { assembly: new Map(), part: new Map(), uniqueId: new Map() };
    let processed = 0;
    let failed = 0;
    for (const { modelId, objectRuntimeIds } of modelObjects) {
      for (let index = 0; index < objectRuntimeIds.length; index += 200) {
        const batch = objectRuntimeIds.slice(index, index + 200);
        try {
          const objects = await API.viewer.getObjectProperties(modelId, batch);
          for (const object of objects || []) mapPropertyValues(object, modelId, maps);
        } catch (error) {
          failed += batch.length;
          log(`Property read failed for ${modelId}, batch ${index}`, error.message);
        }
        processed += batch.length;
        el("loadingText").textContent = `Reading ${scope}… (${processed.toLocaleString()}/${total.toLocaleString()})`;
      }
    }

    state.modelObjects = modelObjects;
    state.assemblies = [...maps.assembly].map(([value, entries]) => ({ value, entries })).sort((a, b) => naturalCompare(a.value, b.value));
    state.parts = [...maps.part].map(([value, entries]) => ({ value, entries })).sort((a, b) => naturalCompare(a.value, b.value));
    state.uniqueIds = [...maps.uniqueId].map(([value, entries]) => ({ value, entries })).sort((a, b) => naturalCompare(a.value, b.value));
    assignBrowserCosts();
    renderBrowser();

    const subject = selectedOnly ? "Selection" : "Model";
    if (total === failed) {
      el("emptyState").hidden = true;
      const objectType = selectedOnly ? "selected objects" : "model objects";
      setModelReadStatus("error", `Couldn't read any ${objectType}. Check Advanced → Debug log.`);
    } else if (failed) {
      setModelReadStatus("warning", `${subject} read incomplete. ${failed.toLocaleString()} of ${total.toLocaleString()} objects could not be checked.`);
    } else {
      const count = total.toLocaleString();
      setModelReadStatus("complete", `${subject} read complete. ${count} object${total === 1 ? "" : "s"} checked.`);
      if (selectedOnly) setResult(`Showing browser values for ${count} selected object${total === 1 ? "" : "s"}.`, "ok");
    }
    log("Model browser refreshed", { scope, objects: processed, failed, assemblies: state.assemblies.length, parts: state.parts.length, uniqueIds: state.uniqueIds.length });
  } catch (error) {
    setModelReadStatus("error", "Couldn't refresh the model browser. Check Advanced → Debug log.");
    log("Model browser refresh failed", error.message);
  } finally {
    refreshButton.disabled = false;
    el("exportButton").disabled = !visibleBrowserItems().length;
  }
}

function getGroupKey(value) {
  const separator = value.match(/^(.+)[._-][^._-]+$/);
  if (separator) return separator[1];
  const prefix = value.match(/^([A-Za-z]+)/);
  return prefix && prefix[1].length < value.length ? prefix[1] : value;
}

function buildBrowserGroups(items) {
  const grouped = new Map();
  for (const item of items) {
    const group = getGroupKey(item.value);
    if (!grouped.has(group)) grouped.set(group, []);
    grouped.get(group).push(item);
  }
  return [...grouped].map(([group, children]) => ({ group, items: children, entries: children.flatMap((item) => item.entries) }))
    .sort((a, b) => naturalCompare(a.group, b.group));
}

function currentItems() {
  return state.activeTab === "assembly" ? state.assemblies : state.activeTab === "part" ? state.parts : state.uniqueIds;
}

function visibleBrowserItems() {
  const filter = normalize(el("filterInput").value);
  const items = currentItems();
  return filter ? items.filter((item) => normalize(item.value).includes(filter)) : items;
}

function currentBrowserLabel() {
  return state.activeTab === "assembly" ? "Assembly" : state.activeTab === "part" ? "Part" : "Unique ID";
}

function renderCounts() {
  el("assemblyCount").textContent = state.assemblies.length ? `(${state.assemblies.length})` : "";
  el("partCount").textContent = state.parts.length ? `(${state.parts.length})` : "";
  el("uniqueIdCount").textContent = state.uniqueIds.length ? `(${state.uniqueIds.length})` : "";
}

function selectorFor(entries) {
  const byModel = new Map();
  for (const entry of entries) {
    if (!byModel.has(entry.modelId)) byModel.set(entry.modelId, []);
    byModel.get(entry.modelId).push(entry.objectRuntimeId ?? entry.objectId);
  }
  return { modelObjectIds: [...byModel].map(([modelId, objectRuntimeIds]) => ({ modelId, objectRuntimeIds: uniqueIds(objectRuntimeIds) })) };
}

function countBrowserObjects(entries) {
  return selectorFor(entries).modelObjectIds.reduce((count, model) => count + model.objectRuntimeIds.length, 0);
}

function browserCsvCell(value) {
  const text = String(value);
  // Keep model-supplied values from becoming formulas when opened in a spreadsheet.
  const safeText = typeof value === "string" && /^[\s\uFEFF]*[=+@-]/u.test(text) ? `'${text}` : text;
  return `"${safeText.replace(/"/g, '""')}"`;
}

function exportCurrentList() {
  const items = visibleBrowserItems();
  if (el("refreshButton").disabled || !items.length) return;

  const rows = [["Group", PROPERTY_NAMES[state.activeTab], "Quantity", "Cost (INR)"]];
  const isUniqueId = state.activeTab === "uniqueId";
  for (const groupData of buildBrowserGroups(items)) {
    for (const item of groupData.items) {
      const quantity = isUniqueId ? 1 : countBrowserObjects(item.entries);
      rows.push([groupData.group, item.value, quantity, item.missing ? "" : item.cost / 100]);
    }
  }
  const csv = rows.map((row) => row.map(browserCsvCell).join(",")).join("\r\n") + "\r\n";
  const file = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = `4est-${currentBrowserLabel().toLowerCase().replace(/\s+/g, "-")}.csv`;
  try {
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function selectAndZoom(entries, message) {
  try {
    const selector = selectorFor(entries);
    await API.viewer.setSelection(selector, "set");
    await API.viewer.setCamera(selector, { animationTime: 800 });
    setResult(message, "ok");
  } catch (error) {
    setResult("Found the object(s), but couldn't select or zoom. Try again.", "error");
    log("setSelection/setCamera failed", error.message);
  }
}

function createQuantityBadge(quantity, title) {
  const badge = document.createElement("span");
  badge.className = "group-quantity";
  badge.textContent = `Qty ${quantity.toLocaleString()}`;
  badge.title = title;
  return badge;
}

function createCostLabel(cost, missing) {
  const label = document.createElement("span");
  label.className = "browser-cost";
  label.textContent = cost === null ? "—" : "₹" + costFormat.format(cost / 100);
  if (missing) {
    label.classList.add("incomplete");
    if (cost !== null) label.textContent += " *";
    label.title = `${cost === null ? "Cost unavailable" : "Partial cost"} · ${missing} missing or conflicting UDA_COST value(s)`;
  } else {
    label.title = "Cost (INR)";
  }
  return label;
}

function renderBrowser() {
  closeColourPopover();
  renderCounts();
  const list = el("browserList");
  list.replaceChildren();
  const items = currentItems();
  const filter = normalize(el("filterInput").value);
  const filtered = visibleBrowserItems();
  el("exportButton").disabled = el("refreshButton").disabled || !filtered.length;
  if (!filtered.length) {
    el("emptyState").hidden = false;
    el("emptyState").textContent = items.length ? "No matches for that filter." : "No values of this type were found in this model.";
    return;
  }
  el("emptyState").hidden = true;
  const isUniqueId = state.activeTab === "uniqueId";
  const expanded = state.expandedGroups[state.activeTab];
  for (const groupData of buildBrowserGroups(filtered)) {
    const open = Boolean(filter) || expanded.has(groupData.group);
    const row = document.createElement("li"); row.className = "group-row";
    const arrow = document.createElement("button"); arrow.className = `arrow ${open ? "open" : ""}`; arrow.textContent = "▶"; arrow.setAttribute("aria-label", "Expand group");
    arrow.addEventListener("click", (event) => { event.stopPropagation(); open ? expanded.delete(groupData.group) : expanded.add(groupData.group); renderBrowser(); });
    const label = document.createElement("span"); label.className = "group-label"; label.textContent = groupData.group;
    const groupCost = sumCosts(groupData.items.map(item => item.cost));
    const missing = groupData.items.reduce((count, item) => count + item.missing, 0);
    row.append(arrow, label, createCostLabel(groupCost.cost, missing));
    if (isUniqueId) {
      row.append(createQuantityBadge(groupData.items.length, "One assembly per Unique ID in this group"));
    } else {
      const count = document.createElement("span");
      count.className = "group-count";
      count.textContent = groupData.items.length;
      count.title = "Distinct values";
      row.append(count, createQuantityBadge(countBrowserObjects(groupData.entries), "Total model objects in this group"));
    }
    const colour = document.createElement("button"); colour.className = "colour-btn"; colour.textContent = "🎨"; colour.type = "button"; colour.title = "Colour"; colour.setAttribute("aria-label", "Colour");
    if (state.coloredGroups[state.activeTab].has(groupData.group)) colour.classList.add("active");
    colour.addEventListener("click", (event) => { event.stopPropagation(); openColourPopover(colour, groupData); });
    row.append(colour);
    row.addEventListener("click", () => selectAndZoom(groupData.entries, `Selected ${groupData.entries.length} object(s) in "${groupData.group}".`));
    list.append(row);
    if (!open) continue;
    const children = document.createElement("ul"); children.className = "group-children";
    for (const item of groupData.items) {
      const child = document.createElement("li"); child.className = "leaf-row";
      const text = document.createElement("span"); text.textContent = item.value; child.append(text);
      child.append(createCostLabel(item.cost, item.missing));
      if (!isUniqueId && item.entries.length > 1) {
        const duplicates = document.createElement("span");
        duplicates.className = "dupe-badge";
        duplicates.textContent = `${item.entries.length}×`;
        child.append(duplicates);
      }
      child.addEventListener("click", (event) => { event.stopPropagation(); selectAndZoom(item.entries, `Zoomed to "${item.value}".`); });
      children.append(child);
    }
    list.append(children);
  }
}

function hslToRgb(h, s, l) {
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

function randomAssemblyColor() {
  const hue = Math.floor(Math.random() * 360);
  const saturation = 55 + Math.random() * 30;
  const lightness = 42 + Math.random() * 16;
  const [r, g, b] = hslToRgb(hue, saturation, lightness);
  return { r, g, b, a: 255 };
}

async function setEntryColor(entry, color) {
  try {
    await API.viewer.setObjectState(
      { modelObjectIds: [{ modelId: entry.modelId, objectRuntimeIds: [entry.objectRuntimeId] }] },
      { color }
    );
    return true;
  } catch (err) {
    log(`setObjectState (colour) failed for ${entry.modelId}/${entry.objectRuntimeId}`, err.message);
    return false;
  }
}

async function applyGroupColours(groupData) {
  const assignments = groupData.entries.map((entry) => ({
    modelId: entry.modelId,
    objectRuntimeId: entry.objectRuntimeId,
    color: randomAssemblyColor()
  }));
  for (const assignment of assignments) await setEntryColor(assignment, assignment.color);
  state.coloredGroups[state.activeTab].set(groupData.group, assignments);
  log(`Applied random colours to "${groupData.group}"`, { assembliesColored: assignments.length });
}

async function clearGroupColours(groupName) {
  const assignments = state.coloredGroups[state.activeTab].get(groupName);
  if (!assignments) return;
  for (const assignment of assignments) await setEntryColor(assignment, "reset");
  state.coloredGroups[state.activeTab].delete(groupName);
  log(`Cleared colours for "${groupName}"`);
}

async function toggleGroupColour(groupData, on) {
  if (on) {
    setResult(`Applying random colours to "${groupData.group}"...`);
    await applyGroupColours(groupData);
    setResult(`Coloured ${groupData.entries.length} assembly(ies) in "${groupData.group}".`, "ok");
  } else {
    await clearGroupColours(groupData.group);
    setResult(`Colours cleared for "${groupData.group}".`);
  }
}

function setVisibleGroupColourButton(active) {
  const button = el("colourGroupsButton");
  button.classList.toggle("active", active);
  button.setAttribute("aria-pressed", String(active));
  button.title = active ? "Reset visible group colours" : "Colour each visible group";
  button.setAttribute("aria-label", button.title);
}

async function colourVisibleGroups() {
  if (!API) {
    setResult("Still connecting to Trimble Connect — try again in a moment.", "error");
    return;
  }

  const button = el("colourGroupsButton");
  button.disabled = true;
  const originalLabel = button.textContent;
  button.textContent = "…";
  try {
    if (state.visibleGroupColourSelectors.length) {
      const remaining = [];
      let reset = 0;
      for (const group of state.visibleGroupColourSelectors) {
        try {
          await API.viewer.setObjectState(group.selector, { color: "reset" });
          reset += 1;
        } catch (error) {
          remaining.push(group);
          log(`Group colour reset failed for ${group.name}`, error.message);
        }
      }
      state.visibleGroupColourSelectors = remaining;
      saveVisibleGroupColourSelectors();
      setVisibleGroupColourButton(remaining.length > 0);
      setResult(
        remaining.length
          ? `Reset ${reset} group(s); ${remaining.length} group(s) could not be reset. Try again.`
          : `Restored the original model colours for ${reset} group(s).`,
        remaining.length ? "warn" : "ok"
      );
      return;
    }

    const groups = buildBrowserGroups(visibleBrowserItems());
    if (!groups.length) {
      setResult("There are no visible groups to colour.", "error");
      return;
    }

    const colouredSelectors = [];
    let failed = 0;
    for (const groupData of groups) {
      try {
        // One selector and one colour per group: every HME01 member shares a
        // colour, every JHME01 member shares another, and so on.
        const selector = selectorFor(groupData.entries);
        await API.viewer.setObjectState(selector, { color: randomAssemblyColor() });
        colouredSelectors.push({ name: groupData.group, selector });
      } catch (error) {
        failed += 1;
        log(`Group colour failed for ${groupData.group}`, error.message);
      }
    }
    state.visibleGroupColourSelectors = colouredSelectors;
    saveVisibleGroupColourSelectors();
    setVisibleGroupColourButton(colouredSelectors.length > 0);
    setResult(
      failed
        ? `Coloured ${colouredSelectors.length} group(s); ${failed} group(s) could not be coloured. Check Advanced → Debug log.`
        : `Applied one colour to each of ${colouredSelectors.length} visible group(s). Click the palette again to reset them.`,
      failed ? "warn" : "ok"
    );
  } finally {
    button.disabled = false;
    button.textContent = originalLabel;
  }
}

function closeColourPopover() {
  if (!activeColourPopover) return;
  activeColourPopover.remove(); activeColourPopover = null;
  document.removeEventListener("click", handleOutsideColourClick, true);
}

function handleOutsideColourClick(event) {
  if (activeColourPopover && !activeColourPopover.contains(event.target)) {
    closeColourPopover();
  }
}

function openColourPopover(anchor, groupData) {
  closeColourPopover();
  const popup = document.createElement("div"); popup.className = "colour-popover";
  const title = document.createElement("div"); title.className = "colour-popover-title"; title.textContent = "Colour";
  const switchLabel = document.createElement("label"); switchLabel.className = "switch";
  const checkbox = document.createElement("input"); checkbox.type = "checkbox"; checkbox.checked = state.coloredGroups[state.activeTab].has(groupData.group);
  const slider = document.createElement("span"); slider.className = "slider";
  switchLabel.append(checkbox, slider); popup.append(title, switchLabel);
  checkbox.addEventListener("click", (event) => event.stopPropagation());
  checkbox.addEventListener("change", async () => { checkbox.disabled = true; await toggleGroupColour(groupData, checkbox.checked); checkbox.disabled = false; });
  document.body.append(popup);
  const rect = anchor.getBoundingClientRect();
  popup.style.top = `${rect.bottom + window.scrollY + 4}px`;
  popup.style.left = `${Math.max(8, Math.min(rect.left + window.scrollX, window.innerWidth - popup.offsetWidth - 12))}px`;
  activeColourPopover = popup;
  setTimeout(() => document.addEventListener("click", handleOutsideColourClick, true));
}

function makeMarkupPick(x, y, z, modelId, objectRuntimeId) {
  const pick = {
    type: "point",
    positionX: x,
    positionY: y,
    positionZ: z
  };
  if (modelId && Number.isFinite(objectRuntimeId)) {
    pick.modelId = modelId;
    pick.objectId = objectRuntimeId;
  }
  return pick;
}

function textMarkupForPosition(modelId, objectRuntimeId, text, position) {
  // getObjectPositions returns metres; MarkupPick coordinates are millimetres.
  const positionX = position.x * 1000;
  const positionY = position.y * 1000;
  const positionZ = position.z * 1000;

  return {
    text,
    color: { r: 37, g: 99, b: 235, a: 255 },
    start: makeMarkupPick(positionX, positionY, positionZ, modelId, objectRuntimeId),
    end: makeMarkupPick(positionX, positionY, positionZ + 500)
  };
}

function textMarkupForBox(modelId, objectRuntimeId, text, box) {
  const min = box.min;
  const max = box.max;
  // Viewer geometry is expressed in metres, while markup coordinates are mm.
  const centerX = ((min.x + max.x) / 2) * 1000;
  const centerY = ((min.y + max.y) / 2) * 1000;
  const topZ = max.z * 1000;
  const leaderLength = Math.max((max.z - min.z) * 650, 300);

  return {
    text,
    color: { r: 37, g: 99, b: 235, a: 255 },
    start: makeMarkupPick(centerX, centerY, topZ, modelId, objectRuntimeId),
    end: makeMarkupPick(centerX, centerY, topZ + leaderLength)
  };
}

async function getTagMarkups(items) {
  const byModel = new Map();
  const seen = new Set();

  for (const item of items) {
    // Unique ID values can belong to several physical model objects. Show one
    // representative label for that value; assemblies and parts still tag
    // every matching member.
    const entriesToTag = state.activeTab === "uniqueId" ? item.entries.slice(0, 1) : item.entries;
    for (const entry of entriesToTag) {
      const key = `${entry.modelId}\u0000${entry.objectRuntimeId}\u0000${item.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!byModel.has(entry.modelId)) byModel.set(entry.modelId, []);
      byModel.get(entry.modelId).push({ objectRuntimeId: entry.objectRuntimeId, text: item.value });
    }
  }

  const markups = [];
  for (const [modelId, entries] of byModel) {
    for (let index = 0; index < entries.length; index += 200) {
      const batch = entries.slice(index, index + 200);
      const ids = batch.map((entry) => entry.objectRuntimeId);
      let positionsById = new Map();
      let boxesById = new Map();

      try {
        const positions = await API.viewer.getObjectPositions(modelId, ids);
        positionsById = new Map((positions || []).map((item) => [item.id, item.position]));
      } catch (error) {
        log(`Object positions unavailable for ${modelId}; using bounding boxes`, error.message);
      }

      const entriesWithoutPosition = batch.filter((entry) => !positionsById.has(entry.objectRuntimeId));
      if (entriesWithoutPosition.length) {
        const boxes = await API.viewer.getObjectBoundingBoxes(
          modelId,
          entriesWithoutPosition.map((entry) => entry.objectRuntimeId)
        );
        boxesById = new Map((boxes || []).map((item) => [item.id, item.boundingBox]));
      }

      for (const entry of batch) {
        const position = positionsById.get(entry.objectRuntimeId);
        const box = boxesById.get(entry.objectRuntimeId);
        if (position) {
          markups.push(textMarkupForPosition(modelId, entry.objectRuntimeId, entry.text, position));
        } else if (box?.min && box?.max) {
          markups.push(textMarkupForBox(modelId, entry.objectRuntimeId, entry.text, box));
        } else {
          log("No bounding box available for tag", { modelId, objectRuntimeId: entry.objectRuntimeId, text: entry.text });
        }
      }
    }
  }
  return { markups };
}

async function clearBrowserTags() {
  if (!state.tagMarkupIds.length) return;
  await API.markup.removeMarkups(state.tagMarkupIds);
  state.tagMarkupIds = [];
}

async function tagCurrentList() {
  if (!API?.markup?.addTextMarkup) {
    setResult("Text markups are unavailable in this Trimble Connect session.", "error");
    return;
  }

  const items = visibleBrowserItems();
  if (!items.length) {
    setResult("There are no visible values to tag.", "error");
    return;
  }

  const button = el("tagButton");
  button.disabled = true;
  button.textContent = "Tagging…";
  setResult(`Preparing ${currentBrowserLabel()} tags…`);

  try {
    await clearBrowserTags();
    const { markups } = await getTagMarkups(items);
    if (!markups.length) {
      setResult("No tag positions could be created from the current model objects.", "error");
      return;
    }

    const added = [];
    for (let index = 0; index < markups.length; index += 20) {
      added.push(...await API.markup.addTextMarkup(markups.slice(index, index + 20)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    state.tagMarkupIds = added.map((markup) => markup.id).filter(Number.isFinite);
    setResult(`Added ${added.length} ${currentBrowserLabel().toLowerCase()} tag${added.length === 1 ? "" : "s"}.`, "ok");
    log("Browser tags added", { tab: state.activeTab, requested: items.length, markups: added.length });
  } catch (error) {
    setResult("Couldn't add the current-list tags. Check Advanced → Debug log.", "error");
    log("Browser tagging failed", error.message);
  } finally {
    button.disabled = false;
    button.textContent = "Tag current list";
  }
}

async function deleteAllMarkups() {
  if (!API?.markup?.removeMarkups) {
    setResult("Markup deletion is unavailable in this Trimble Connect session.", "error");
    return;
  }

  const button = el("deleteMarkupsButton");
  button.disabled = true;
  button.textContent = "Deleting…";
  try {
    await API.markup.removeMarkups(undefined);
    state.tagMarkupIds = [];
    setResult("Deleted all markups from the 3D viewer.", "ok");
    log("All viewer markups deleted.");
  } catch (error) {
    setResult("Couldn't delete the viewer markups. Check Advanced → Debug log.", "error");
    log("Delete all markups failed", error.message);
  } finally {
    button.disabled = false;
    button.textContent = "Delete all markups";
  }
}

function clearPartialResults() { state.partialMatches = []; state.expandedPartialGroups.clear(); el("partialMatchResults").replaceChildren(); el("partialMatchResults").hidden = true; }

function buildPartialGroups(matches) {
  const values = new Map();
  for (const match of matches) {
    const key = `${match.property}\u0000${match.value}`;
    if (!values.has(key)) values.set(key, { property: match.property, value: match.value, entries: [] });
    const item = values.get(key);
    if (!item.entries.some((entry) => entry.modelId === match.modelId && entry.objectRuntimeId === match.objectRuntimeId)) item.entries.push(match);
  }
  const groups = new Map();
  for (const item of values.values()) { if (!groups.has(item.property)) groups.set(item.property, []); groups.get(item.property).push(item); }
  return [...groups].map(([group, items]) => ({ group, items: items.sort((a, b) => naturalCompare(a.value, b.value)) })).sort((a, b) => naturalCompare(a.group, b.group));
}

function renderPartialResults() {
  const container = el("partialMatchResults"); container.replaceChildren();
  const list = document.createElement("ul"); list.className = "partial-list";
  for (const groupData of buildPartialGroups(state.partialMatches)) {
    const open = state.expandedPartialGroups.has(groupData.group);
    const row = document.createElement("li"); row.className = "partial-group-row";
    const arrow = document.createElement("button"); arrow.className = `arrow ${open ? "open" : ""}`; arrow.textContent = "▶"; arrow.setAttribute("aria-label", "Expand results");
    arrow.addEventListener("click", () => { open ? state.expandedPartialGroups.delete(groupData.group) : state.expandedPartialGroups.add(groupData.group); renderPartialResults(); });
    const label = document.createElement("span"); label.className = "group-label"; label.textContent = groupData.group;
    const count = document.createElement("span"); count.className = "group-count"; count.textContent = groupData.items.length;
    row.append(arrow, label, count); list.append(row);
    if (!open) continue;
    const children = document.createElement("ul"); children.className = "group-children";
    for (const item of groupData.items) {
      const child = document.createElement("li"); child.className = "leaf-row"; child.textContent = item.value;
      if (item.entries.length > 1) { const duplicates = document.createElement("span"); duplicates.className = "dupe-badge"; duplicates.textContent = `${item.entries.length}×`; child.append(duplicates); }
      child.addEventListener("click", () => selectAndZoom(item.entries, `Zoomed to "${item.value}".`)); children.append(child);
    }
    list.append(children);
  }
  container.append(list); container.hidden = false;
}

async function searchLocator() {
  if (!API) return setResult("Still connecting to Trimble Connect — try again in a moment.", "error");
  const target = display(el("locatorInput").value);
  if (!target) return setResult("Type a drawing number, mark, SKU, or position first.", "error");
  const partial = document.querySelector('input[name="searchMode"]:checked')?.value === "partial";
  const button = el("findButton"); button.disabled = true; button.querySelector(".btn-label").textContent = "Searching…";
  clearPartialResults(); setResult();
  const found = [];
  try {
    for (const { modelId, objectRuntimeIds } of await getAllModelObjectIds()) {
      for (let index = 0; index < objectRuntimeIds.length; index += 200) {
        const objects = await API.viewer.getObjectProperties(modelId, objectRuntimeIds.slice(index, index + 200));
        for (const object of objects || []) {
          propertySets: for (const propertySet of object.properties || []) {
            for (const property of propertySet.properties || []) {
              const propertyValue = normalize(property.value);
              const matches = partial ? propertyValue.includes(normalize(target)) : propertyValue === normalize(target);
              if (matches) {
                found.push({ modelId, objectRuntimeId: object.id, property: property.name || "Other", value: display(property.value) });
                break propertySets;
              }
            }
          }
        }
      }
    }
    if (!found.length) return setResult(`Couldn't find anything matching "${target}".`, "error");
    if (partial) { state.partialMatches = found; renderPartialResults(); return setResult(`Found ${found.length} partial match${found.length === 1 ? "" : "es"}. Choose a value below to select and zoom.`, "ok"); }
    await selectAndZoom(found, found.length === 1 ? `Zoomed to "${target}".` : `Selected and zoomed to ${found.length} matching object(s).`);
  } catch (error) { setResult("Search failed. Check Advanced → Debug log.", "error"); log("Locator search failed", error.message); }
  finally { button.disabled = false; button.querySelector(".btn-label").textContent = "Find & Zoom"; }
}

function setDrawingNo(value, source) {
  el("drawingNoValue").textContent = value || "NOT RECEIVED";
  el("drawingNoSource").textContent = `Source: ${source}`;
  if (value && !el("locatorInput").value.trim()) el("locatorInput").value = value;
}

function detectDrawingNo() {
  const sources = [
    ["extension URL", window.location.href],
    ["document referrer", document.referrer]
  ];
  for (const [source, url] of sources) {
    try {
      const drawingNo = new URL(url).searchParams.get("drawingNo")?.trim();
      if (drawingNo) { setDrawingNo(drawingNo, source); return; }
    } catch { /* An unavailable or non-URL referrer is not an error. */ }
  }
  setDrawingNo("", "No drawing number found in accessible link sources");
}

async function runPendingBridgeSearch() {
  if (!API || !pendingBridgeDrawingNo || pendingBridgeDrawingNo === lastBridgeDrawingNo) return;
  const drawingNo = pendingBridgeDrawingNo; pendingBridgeDrawingNo = ""; lastBridgeDrawingNo = drawingNo;
  el("locatorInput").value = drawingNo; setDrawingNo(drawingNo, "4EST Drawing Locator Bridge"); await searchLocator();
}

window.addEventListener("message", (event) => {
  if (event.origin !== "https://web.connect.trimble.com") return;
  if (event.data?.type !== "4est-drawing-locator:open-drawing" || typeof event.data.drawingNo !== "string" || !event.data.drawingNo.trim()) return;
  pendingBridgeDrawingNo = event.data.drawingNo.trim(); runPendingBridgeSearch();
});

async function inspectSelection() {
  try {
    const selection = await API.viewer.getSelection();
    for (const model of selection || []) {
      const ids = (model.objectRuntimeIds || []).slice(0, 5);
      if (ids.length) log(`Properties for ${model.modelId}`, await API.viewer.getObjectProperties(model.modelId, ids));
    }
    setResult("Properties were added to the debug log.", "ok");
  } catch (error) { setResult("Couldn't read the selected part's properties.", "error"); log("Inspect selection failed", error.message); }
}

function setupUI() {
  setVisibleGroupColourButton(state.visibleGroupColourSelectors.length > 0);
  document.querySelectorAll("[data-tab]").forEach((button) => button.addEventListener("click", () => {
    state.activeTab = button.dataset.tab;
    document.querySelectorAll("[data-tab]").forEach((tab) => tab.classList.toggle("active", tab === button));
    el("filterInput").value = ""; renderBrowser();
  }));
  el("filterInput").addEventListener("input", renderBrowser);
  el("refreshButton").addEventListener("click", () => refreshModel(true));
  el("colourGroupsButton").addEventListener("click", colourVisibleGroups);
  el("tagButton").addEventListener("click", tagCurrentList);
  el("exportButton").addEventListener("click", exportCurrentList);
  el("deleteMarkupsButton").addEventListener("click", deleteAllMarkups);
  el("findButton").addEventListener("click", searchLocator);
  el("locatorInput").addEventListener("keydown", (event) => { if (event.key === "Enter") searchLocator(); });
  el("inspectButton").addEventListener("click", inspectSelection);
}

async function connectToTrimble() {
  try {
    if (!window.TrimbleConnectWorkspace) throw new Error("Trimble Connect Workspace API did not load.");
    API = await TrimbleConnectWorkspace.connect(window.parent, (event, data) => {
      log(`Workspace event: ${event}`, data);
      if (event === "extension.command") {
        const match = String(typeof data === "string" ? data : JSON.stringify(data)).match(/drawingNo=([^&"'\s]+)/i);
        if (match?.[1]) { pendingBridgeDrawingNo = decodeURIComponent(match[1]); setDrawingNo(pendingBridgeDrawingNo, "extension command"); runPendingBridgeSearch(); }
      }
    });
    setConnectionBanner("Connected", "ok");
    try { el("projectInfo").textContent = JSON.stringify(await API.project.getProject(), null, 2); } catch (error) { log("Project read failed", error.message); }
    await refreshModel(); await runPendingBridgeSearch();
  } catch (error) { setConnectionBanner("Couldn't connect to Trimble Connect. Try refreshing the page.", "error"); log("Workspace connection failed", error.message); }
}

(async function main() { el("debugLog").textContent = "Starting 4EST Part, Assembly & Drawing Locator…"; setupUI(); detectDrawingNo(); await connectToTrimble(); })();
