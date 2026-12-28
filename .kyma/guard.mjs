// Copied from Kyma (scripts/host/guard.js) by install-guard. Do not edit here: change it in Kyma and install again.
// Kyma's design-first guard: does the UI a pull request adds come from a design, or from a pattern the
// designer approved? One file with no dependencies but Node and TypeScript, so the same code runs in
// Kyma's CLI (`npm run host -- guard`) and, copied into a host repo as .kyma/guard.mjs, in GitHub Actions.
//
// What it reads (a host's .kyma/ folder in CI, hosts/<host>/ in Kyma):
//   patterns.json  the approved patterns: parts (a primitive file's components) with capabilities and the
//                  props and compositions already in use, page layouts, raw elements that have a primitive,
//                  and who may decide. Written by `host patterns` (scan, then the designer approves).
//   figma.json     optional: designed work, with its frames and the files they cover.
// What it judges: only lines the PR changed (d-01). Per changed UI file, one verdict:
//   Designed (the file is covered by a piece of designed work), Overridden (a decider gave a reason),
//   Needs design (a capability, prop, composition, layout or hand-built element that is not approved), or
//   Approved pattern. Words for people come from the research decisions (2026-12-design-first-guard).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { checkSource, voiceNouns } from './check.js';

// ---------- TypeScript, from the host or from .kyma/.deps ----------
let ts;
function typescript(root) {
  if (ts) return ts;
  const here = path.dirname(fileURLToPath(import.meta.url));
  // .deps first (what the workflow installs), then the repo, then wherever this file sits. A candidate must
  // really be the compiler: some machines put a stub called typescript on the global path.
  for (const from of [path.join(here, '.deps/x.js'), path.join(root ?? process.cwd(), 'x.js'), path.join(here, 'x.js')]) {
    try { const t = createRequire(from)('typescript'); if (typeof t?.createSourceFile === 'function') { ts = t; return ts; } } catch { /* next */ }
  }
  throw new Error('TypeScript was not found: install it in the repo, or in .kyma/.deps (npm i --prefix .kyma/.deps typescript).');
}

// ---------- capabilities: behaviour named for people ----------
// A prop or a composition is turned into a capability name people recognise ("column resizing"). The
// rules are general, not per host; anything they do not name is still judged, under its own name.
// The appearance rules that block: colours the themes cannot re-map. Others are notes.
export const BLOCKING_APPEARANCE = new Set(['raw-colour', 'palette-class']);
const PLAIN_PROPS = new Set(['key', 'ref', 'className', 'style', 'id', 'children', 'title', 'role', 'tabIndex', 'as', 'asChild']);
const CAP_PROP_RULES = [
  [/resiz|colwidth|columnwidth|minwidth|maxwidth/i, 'column resizing'],
  [/sort/i, 'sorting'],
  [/select|checked|onCheck/i, 'row selection'],
  [/expand|collaps/i, 'expandable rows'],
  [/drag|drop|dnd|reorder/i, 'drag to reorder'],
  [/virtual|overscan/i, 'virtual scrolling'],
  [/sticky/i, 'sticky header'],
  [/pag(e|ination)/i, 'pagination'],
  [/filter/i, 'filters'],
  [/edit/i, 'inline editing'],
];
const CAP_CLASS_RULES = [[/(^|:)cursor-col-resize$|(^|:)resize-x$|(^|:)resize$/, 'column resizing'], [/(^|:)sticky$/, 'sticky header']];
const CAP_CHILD_RULES = [
  [/^(Input|TextArea|Textarea|Select|Switch|DateField|Combobox)/, 'inline editing'],
  [/^(Checkbox|CheckboxWithLabel)/, 'row selection'],
  [/(Menu|Popover)/, 'row menu'],
];
const humanize = (s) => s.replace(/^on(?=[A-Z])/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]/g, ' ').toLowerCase().trim();
export function capabilityOfProp(prop, value = '') {
  if (prop === 'className') { for (const t of String(value).split(/\s+/)) for (const [re, cap] of CAP_CLASS_RULES) if (re.test(t)) return cap; return null; }
  for (const [re, cap] of CAP_PROP_RULES) if (re.test(prop)) return cap;
  return null;
}
/** Parts whose behaviour has names: tables, lists, grids (their rows, cells and headers). */
export const collectionLike = (tag) => /Table|Row|Cell|Header|Grid|List/.test(tag);

// ---------- which props a designer judges ----------
// Decided 14 Dec 2026, after the first scan of a real codebase proposed 642 patterns, a quarter of them
// wiring like onChange: a prop is a pattern only when it changes how a part looks or what it is. The scan
// (seedPatterns) and the check (judgeFile) both use classifyProp, so nothing is judged that cannot be
// approved, and nothing is approved that is never judged.
/** Data and wiring: the value a part holds, form plumbing, focus, timing. Nothing to see or approve. */
const WIRING_PROPS = new Set(['value', 'defaultValue', 'name', 'form', 'formAction', 'action', 'method', 'encType', 'target', 'rel',
  'htmlFor', 'autoFocus', 'autoComplete', 'min', 'max', 'step', 'minLength', 'maxLength', 'pattern', 'inputMode', 'accept',
  'defaultChecked', 'defaultOpen', 'open', 'isOpen', 'checked', 'layoutId', 'delayDuration', 'skipDelayDuration',
  'disableHoverableContent', 'replace', 'prefetch', 'preventScrollReset', 'reloadDocument', 'state', 'fetcherKey', 'navigate',
  'download', 'lang', 'dir', 'forceMount', 'modal', 'loop', 'avoidCollisions', 'collisionPadding']);
/** Parts that are interactive by nature: a handler on them is wiring, not new behaviour. */
export const interactiveLike = (tag) => /Button|Link|Input|Select|Checkbox|Switch|Radio|Toggle|Menu|Dialog|Popover|Tooltip|Tab|Slider|Combobox|Field|Form|Text[Aa]rea|Sheet|Drawer|Accordion|Collapsible|Picker|Calendar|Command|Search|Upload|Dropzone|Trigger|Item|Option|Close|Copy|Clipboard|Shortcut/.test(tag);
const CLICK_HANDLER = /^on(Click|Press|PointerDown|PointerUp|MouseDown|MouseUp|DoubleClick|KeyDown|KeyUp|Select)$/;
const HOVER_HANDLER = /^on(MouseEnter|MouseLeave|MouseOver|PointerEnter|PointerLeave|Hover|HoverChange)$/;
/** Events every control fires: the plumbing behind a value or a focus. A handler named after a feature
 * (onDensityChange, onRemove) is not here: it adds something people see, so it stays a pattern. */
const GENERIC_HANDLER = /^on(Change|ValueChange|CheckedChange|OpenChange|PressedChange|Input|Submit|Reset|Blur|Focus|FocusIn|FocusOut|KeyPress|Paste|Copy|Cut|Scroll|Wheel|Load|Error|AnimationEnd|AnimationStart|TransitionEnd|OpenAutoFocus|CloseAutoFocus|EscapeKeyDown|InteractOutside|PointerDownOutside|FocusOutside|AutoHide|Composition\w*|Context\w*|Touch\w*|Drag\w*|Drop)$/;
/**
 * What a prop on a part's element is to the designer:
 *   { kind: 'ignore' }                    plain React or wiring: not proposed, not judged
 *   { kind: 'capability', capability }    behaviour with a name ("clickable", "sorting")
 *   { kind: 'prop' }                      changes how the part looks or what it is: a pattern
 */
export function classifyProp(tag, name, value = '') {
  if (name.startsWith('data-') || name.startsWith('aria-')) return { kind: 'ignore' };
  if (name === 'className') {
    const cap = collectionLike(tag) ? capabilityOfProp('className', value) : null;
    return cap ? { kind: 'capability', capability: cap } : { kind: 'ignore' };
  }
  if (PLAIN_PROPS.has(name)) return { kind: 'ignore' };
  const cap = collectionLike(tag) ? capabilityOfProp(name) : null;
  if (cap) return { kind: 'capability', capability: cap };
  if (WIRING_PROPS.has(name) || /^set[A-Z]/.test(name)) return { kind: 'ignore' };
  // A button's type is form wiring; an input's type (date, password) changes what it is.
  if (name === 'type' && /Button|Link|Form/.test(tag)) return { kind: 'ignore' };
  if (/^on[A-Z]/.test(name)) {
    // A Card or a row that starts answering clicks is new behaviour; a Button's onClick is wiring.
    const pointer = CLICK_HANDLER.test(name) || HOVER_HANDLER.test(name);
    if (pointer && !interactiveLike(tag)) return { kind: 'capability', capability: CLICK_HANDLER.test(name) ? 'clickable' : 'hover behaviour' };
    if (pointer || GENERIC_HANDLER.test(name)) return { kind: 'ignore' };
    return { kind: 'prop' };
  }
  return { kind: 'prop' };
}
export function capabilityOfChild(child) {
  for (const [re, cap] of CAP_CHILD_RULES) if (re.test(child)) return cap;
  return null;
}

// ---------- facts: what a TSX file renders and does ----------
/**
 * Every JSX element with its props (name, value text, line), its nearest enclosing component, and the
 * page layout: the layout elements in tree order, nested. Lines are 1-based.
 */
export function facts(file, src, { layoutElements = [] } = {}) {
  const T = typescript(path.dirname(file));
  const sf = T.createSourceFile(file, src, T.ScriptTarget.Latest, true, T.ScriptKind.TSX);
  const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const endLine = (n) => sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
  const layoutSet = new Set(layoutElements);
  const elements = [];
  const flagged = /useFeatureFlag|featureFlag|isFeatureEnabled|FeatureFlag|flags?\./.test(src);
  const layoutTree = [];
  const visit = (n, parents, layoutParent) => {
    if (T.isJsxElement(n) || T.isJsxSelfClosingElement(n)) {
      const open = T.isJsxElement(n) ? n.openingElement : n;
      const tag = open.tagName.getText(sf);
      const props = open.attributes.properties.filter(T.isJsxAttribute).map((a) => {
        const lit = literalOf(T, a.initializer);
        return {
          name: a.name.getText(sf),
          value: lit ?? (a.initializer ? a.initializer.getText(sf).replace(/^["'{`]|["'}`]$/g, '') : 'true'),
          // A value written in the code ("small", true, 2), not computed: repetition is measured per value.
          literal: lit !== null,
          line: line(a), endLine: endLine(a),
        };
      });
      const el = { tag, line: line(open), endLine: endLine(open), props, parent: parents[parents.length - 1] ?? null, ancestors: parents.slice(-6) };
      elements.push(el);
      let nextLayout = layoutParent;
      if (layoutSet.has(tag)) { const node = { tag, children: [] }; (layoutParent ? layoutParent.children : layoutTree).push(node); nextLayout = node; }
      const kids = T.isJsxElement(n) ? n.children : [];
      for (const k of kids) visit(k, [...parents, tag], nextLayout);
      // props can hold JSX too (render props, cells)
      for (const a of open.attributes.properties) T.forEachChild(a, (c) => visit(c, [...parents, tag], nextLayout));
      return;
    }
    T.forEachChild(n, (c) => visit(c, parents, layoutParent));
  };
  visit(sf, [], null);
  // Exported components and their line ranges, so a change to a part can name what changed.
  const components = [];
  for (const st of sf.statements) {
    const exported = st.modifiers?.some((m) => m.kind === T.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if (T.isFunctionDeclaration(st) && st.name) components.push({ name: st.name.text, line: line(st), endLine: endLine(st) });
    if (T.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (T.isIdentifier(d.name)) components.push({ name: d.name.text, line: line(st), endLine: endLine(st) });
  }
  return { file, elements, layout: layoutSignature(layoutTree), flagged, components };
}

/** The literal value of a JSX attribute: "small", "true" (a bare prop), "2"; null when computed. */
function literalOf(T, init) {
  if (!init) return 'true';
  if (T.isStringLiteral(init)) return init.text;
  if (!T.isJsxExpression(init) || !init.expression) return null;
  const e = init.expression;
  if (T.isStringLiteral(e) || T.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (e.kind === T.SyntaxKind.TrueKeyword) return 'true';
  if (e.kind === T.SyntaxKind.FalseKeyword) return 'false';
  if (T.isNumericLiteral(e)) return e.text;
  return null;
}

/** "NavBar > PageBody > ResizablePanelGroup(ResizablePanel ×3)": stable, readable, comparable. */
export function layoutSignature(tree) {
  const one = (n) => {
    const kids = [];
    for (const c of n.children.map(one)) { const last = kids[kids.length - 1]; if (last && last.s === c) last.n++; else kids.push({ s: c, n: 1 }); }
    const inner = kids.map((k) => (k.n > 1 ? `${k.s} ×${k.n}` : k.s)).join(', ');
    return inner ? `${n.tag}(${inner})` : n.tag;
  };
  // A page's layout is its main render: early returns (not found, loading) are smaller trees.
  const size = (n) => 1 + n.children.reduce((a, c) => a + size(c), 0);
  const main = [...tree].sort((a, b) => size(b) - size(a))[0];
  return main ? one(main) : null;
}

// ---------- the registry ----------
export function partIndex(patterns) {
  const byElement = new Map();
  for (const [part, p] of Object.entries(patterns.parts ?? {})) for (const e of p.elements ?? []) byElement.set(e, part);
  return byElement;
}
const approvedNote = (x) => (x?.auto ? 'established in the code' : x?.approvedBy ? `approved by ${x.approvedBy}${x.approvedAt ? `, ${shortDate(x.approvedAt)}` : ''}` : 'approved');
export const shortDate = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? String(iso) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }); };
const isApproved = (x) => x && x.status === 'approved';
/** A one-off found in the code is said so: it exists, once, and repeating it needs design. */
const notYet = (x) => (x?.status === 'exception' ? 'is a one-off in the code, not an approved pattern yet' : 'is not an approved pattern yet');
/** Props are entries like capabilities; an older list of names counts as approved. */
export function propEntry(P, key) {
  if (Array.isArray(P?.props)) return P.props.includes(key) ? { status: 'approved' } : null;
  return P?.props?.[key] ?? null;
}

/**
 * What one file uses on the changed lines, judged against the registry.
 * changed: Set of line numbers, or 'all'. Returns { uses: [{ part, capability?, ok, why, lines }], layout }.
 */
export function judgeFile(f, patterns, changed, { baseLayout = undefined } = {}) {
  const byElement = partIndex(patterns);
  const raw = patterns.rawElements ?? {};
  const hit = (a, b) => changed === 'all' || [...Array(b - a + 1).keys()].some((i) => changed.has(a + i));
  const uses = [];
  const add = (u) => { const k = `${u.part}|${u.capability ?? u.prop ?? ''}|${u.ok}`; const ex = uses.find((x) => x.k === k); if (ex) ex.lines.push(...u.lines); else uses.push({ ...u, k }); };
  for (const el of f.elements) {
    const part = byElement.get(el.tag);
    // a plain element doing a table's job by class name, e.g. a resize handle inside a header cell
    if (!part && /^[a-z]/.test(el.tag) && hit(el.line, el.endLine)) {
      const hostTag = el.ancestors.filter((a) => byElement.has(a) && collectionLike(a)).pop();
      const cls = el.props.find((x) => x.name === 'className');
      const cap = hostTag && cls ? capabilityOfProp('className', cls.value) : null;
      if (cap) add(capUse(byElement.get(hostTag), patterns.parts[byElement.get(hostTag)], cap, el.line));
    }
    if (!part && /^[a-z]/.test(el.tag) && raw[el.tag]) {
      if (!hit(el.line, el.endLine)) continue;
      add({ part: raw[el.tag].part ?? raw[el.tag], ok: false, kind: 'hand-built', why: `${raw[el.tag].part ?? raw[el.tag]}: built by hand instead of the approved ${raw[el.tag].part ?? raw[el.tag]}`, lines: [el.line] });
      continue;
    }
    // composition: a component from another part placed in a table's cell, row or header (a menu, a
    // checkbox, an input), or a table's own menu cell
    if (/^[A-Z]/.test(el.tag) && hit(el.line, el.endLine)) {
      const hostTag = el.ancestors.filter((a) => byElement.has(a) && collectionLike(a)).pop();
      const cap = capabilityOfChild(el.tag);
      if (cap && hostTag && byElement.get(hostTag) !== part) add(capUse(byElement.get(hostTag), patterns.parts[byElement.get(hostTag)], cap, el.line));
      else if (cap && part && collectionLike(el.tag) && /Menu/.test(el.tag)) add(capUse(part, patterns.parts[part], cap, el.line));
      else if (!part && hostTag && patterns.strictCompositions && el.parent === hostTag && !(patterns.parts[byElement.get(hostTag)].compositions ?? []).includes(`${hostTag}>${el.tag}`)) {
        add({ part: byElement.get(hostTag), prop: `${hostTag}>${el.tag}`, ok: false, kind: 'composition', why: `${byElement.get(hostTag)}: ${el.tag} inside ${hostTag} is not an approved pattern yet`, lines: [el.line] });
      }
    }
    if (!part) continue;
    const p = patterns.parts[part];
    const elementNew = hit(el.line, el.endLine);
    if (elementNew) add({ part, capability: null, ok: true, kind: 'part', lines: [el.line] });
    // props
    for (const pr of el.props) {
      if (!hit(pr.line, pr.endLine)) continue;
      const c = classifyProp(el.tag, pr.name, pr.value);
      if (c.kind === 'ignore') continue;
      if (c.kind === 'capability') { add(capUse(part, p, c.capability, pr.line)); continue; }
      const key = `${el.tag}.${pr.name}`;
      const pe = propEntry(p, key);
      // A prop that takes a set of values is judged per value when the code writes one ("small");
      // a computed value (variant={v}) is judged as the prop.
      const ve = pr.literal && pe?.values && pe.status !== 'removed' ? (pe.values[pr.value] ?? null) : undefined;
      if (ve !== undefined) {
        const label = `${key}="${pr.value}"`;
        if (isApproved(ve)) { add({ part, prop: label, ok: true, kind: 'prop', note: approvedNote(ve), figma: ve.figma ?? pe.figma ?? null, lines: [pr.line] }); continue; }
        add({ part, prop: label, ok: false, kind: 'prop', why: `${part}: ${humanize(pr.name)} "${pr.value}" (${key}) ${notYet(ve)}`, lines: [pr.line] });
        continue;
      }
      if (isApproved(pe)) { add({ part, prop: key, ok: true, kind: 'prop', note: approvedNote(pe), figma: pe.figma ?? null, lines: [pr.line] }); continue; }
      add({ part, prop: key, ok: false, kind: 'prop', why: `${part}: ${humanize(pr.name)} (${key}) ${notYet(pe)}`, lines: [pr.line] });
    }
  }
  // layout
  let layout = null;
  if (f.layout && baseLayout !== f.layout && (changed === 'all' || baseLayout !== undefined)) {
    const L = patterns.layouts?.[f.layout];
    layout = isApproved(L) ? { ok: true, signature: f.layout, name: L.name ?? layoutName(L), note: approvedNote(L), figma: L.figma ?? null }
      : { ok: false, signature: f.layout, why: `Page layout: ${describeLayout(f.layout, patterns)} is not an approved pattern yet` };
  }
  return { uses: uses.map(({ k, ...u }) => u), layout };
}
/** A new layout in words, against the nearest approved one: "Run page layout with 3 ResizablePanels instead of 2". */
export function describeLayout(sig, patterns) {
  const shape = (x) => x.replace(/ ×\d+/g, '');
  const counts = (x) => Object.fromEntries([...x.matchAll(/(\w+)(?: ×(\d+))?/g)].map((m) => [m[1], +(m[2] ?? 1)]));
  for (const [s, L] of Object.entries(patterns.layouts ?? {})) {
    if (!isApproved(L) || shape(s) !== shape(sig)) continue;
    const a = counts(s), b = counts(sig);
    const diff = Object.keys(b).filter((k) => a[k] !== b[k]).map((k) => `${b[k]} ${k}s instead of ${a[k] ?? 0}`);
    return `${L.name ?? layoutName(L)} with ${diff.join(', ')}`;
  }
  return `a new arrangement (${sig})`;
}
/** "Runs page layout", from the first page that uses it, until the designer names it. */
export function layoutName(L) {
  const ex = L?.examples?.[0];
  if (!ex) return 'Approved page layout';
  const base = path.basename(ex).replace(/\.[jt]sx$/, '').replace(/^_?(app\.)?/, '').replace(/[._$]+/g, ' ').trim();
  return `${base.charAt(0).toUpperCase()}${base.slice(1)} page layout`;
}
/**
 * A change to a part file: Needs design when it touches what the part renders (JSX, class names),
 * because every page that uses the part changes with it. Logic and types do not count.
 */
export function partChange(f) {
  const hit = (a, b) => f.changed === 'all' || [...Array(b - a + 1).keys()].some((i) => f.changed.has(a + i));
  const rendered = f.facts.elements.filter((el) => hit(el.line, el.endLine) || el.props.some((p) => hit(p.line, p.endLine)));
  if (!rendered.length) return { uses: [], layout: null };
  const part = path.basename(f.facts.file).replace(/\.[jt]sx$/, '');
  const comps = [...new Set(f.facts.components?.filter((c) => rendered.some((el) => el.line >= c.line && el.endLine <= c.endLine)).map((c) => c.name) ?? [])];
  const lines = [...new Set(rendered.map((el) => el.props.find((p) => hit(p.line, p.endLine))?.line ?? el.line))].sort((a, b) => a - b);
  return { uses: [{ part, kind: 'part-change', ok: false, why: `${part}: a shared part changed${comps.length ? ` (${comps.join(', ')})` : ''}, so every page that uses it changes`, lines }], layout: null };
}
function capUse(part, p, capability, line) {
  const c = p?.capabilities?.[capability];
  return isApproved(c) ? { part, capability, ok: true, kind: 'capability', note: approvedNote(c), figma: c.figma ?? null, lines: [line] }
    : { part, capability, ok: false, kind: 'capability', why: `${part}: ${capability} ${notYet(c)}`, lines: [line] };
}

// ---------- the verdicts ----------
/** Who can decide today: the designer, or her stand-in between their dates (d-09). */
export function decidersToday(patterns, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const designer = (patterns.deciders ?? []).find((d) => d.role === 'designer') ?? (patterns.deciders ?? [])[0] ?? null;
  const stand = (patterns.deciders ?? []).find((d) => d.role === 'stand-in' && (!d.from || d.from <= day) && (!d.to || day <= d.to)) ?? null;
  return { designer, standIn: stand, ask: stand ?? designer, all: [designer, stand].filter(Boolean) };
}

/**
 * The approved patterns as a page engineers can read on GitHub (.kyma/PATTERNS.md, written at install):
 * what they can build without new design, who decides, and how to ask. Generated from patterns.json,
 * so it always says what the Design check enforces.
 */
export function patternsMarkdown(patterns, { now = new Date() } = {}) {
  const url = (x) => (typeof x?.figma === 'string' ? x.figma : x?.figma?.url ?? x?.figma?.urls?.[0] ?? null);
  const fig = (x) => (url(x) ? ` · [Figma](${url(x)})` : '');
  const cell = (s) => String(s ?? '').replace(/\|/g, '\\|');
  const { designer, standIn } = decidersToday(patterns, now);
  const who = (d) => `${d.name}${d.github ? ` (@${d.github})` : ''}`;
  const L = ['<!-- Generated by Kyma from patterns.json at install. Do not edit: the designer changes patterns in Kyma Studio. -->', '',
    '# Approved patterns', '',
    `What you can build in this repo without new design. The **Kyma / Design check** on every pull request uses exactly this list, read from the base branch.${patterns.asOf ? ` Last changed ${shortDate(patterns.asOf)}.` : ''}`, '',
    `**Who decides:** ${designer ? `${who(designer)}, designer` : 'the designer'}${standIn ? `; ${who(standIn)} stands in${standIn.to ? ` until ${shortDate(standIn.to)}` : ''}` : ''}.`, '',
    '**Need something that is not here?** Ask the designer before you build it: they approve it as a pattern, or design it in Figma. For an urgent fix, they can override the check on your pull request with one sentence.', '',
    '**Appearance:** use the system\'s colour tokens (`text-warning`, `bg-background-bright`…). Raw colours and palette classes (`text-amber-500`) need design.', ''];
  const parts = Object.entries(patterns.parts ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (parts.length) {
    L.push('## Parts', '', 'Use the parts as they are. A change to what a part renders changes every page that uses it, so it needs design.', '');
    for (const [name, p] of parts) {
      const caps = Object.entries(p.capabilities ?? {});
      const props = Object.entries(Array.isArray(p.props) ? Object.fromEntries(p.props.map((k) => [k, { status: 'approved' }])) : p.props ?? {});
      L.push(`### ${name}${fig(p)}`, '', `Elements: ${(p.elements ?? []).map((e) => `\`${e}\``).join(', ') || '—'}.`, '');
      const ok = caps.filter(([, c]) => isApproved(c));
      if (ok.length) L.push(`- **Can:** ${ok.map(([c, v]) => `${c}${url(v) ? ` ([Figma](${url(v)}))` : ''}`).join(', ')}.`);
      // A prop with values lists the approved ones: Paragraph.variant ("small", "base").
      const valuesOf = (v, st) => Object.entries(v?.values ?? {}).filter(([, x]) => (st === 'approved' ? isApproved(x) : x.status === st)).map(([val]) => `"${val}"`);
      const okProps = props.filter(([, v]) => isApproved(v)).map(([k, v]) => `\`${k}\`${v?.values ? ` (${valuesOf(v, 'approved').join(', ') || 'computed values only'})` : ''}`);
      if (okProps.length) L.push(`- **Props:** ${okProps.join(', ')}.`);
      const waiting = [...caps, ...props].filter(([, v]) => (v?.status ?? 'approved') === 'proposed').map(([k]) => k)
        .concat(props.filter(([, v]) => isApproved(v)).flatMap(([k, v]) => valuesOf(v, 'proposed').map((x) => `${k}=${x}`)));
      const once = [...caps, ...props].filter(([, v]) => v?.status === 'exception').map(([k]) => k)
        .concat(props.filter(([, v]) => isApproved(v)).flatMap(([k, v]) => valuesOf(v, 'exception').map((x) => `${k}=${x}`)));
      if (waiting.length) L.push(`- **Not approved yet:** ${waiting.join(', ')}. Ask the designer before using them in new UI.`);
      if (once.length) L.push(`- **One-offs in the code:** ${once.join(', ')}. Used once; they stay, but using them again needs design.`);
      for (const [k, v] of [...caps, ...props].filter(([, x]) => x?.status === 'removed')) {
        L.push(`- **No longer approved:** ${k}${v.removedBy ? `, removed by ${v.removedBy}${v.removedAt ? ` on ${shortDate(v.removedAt)}` : ''}` : ''}${v.removedWhy ? `: "${v.removedWhy}"` : ''}.`);
      }
      if (!ok.length && !okProps.length && !waiting.length && !once.length) L.push('- Used as it is: no capabilities or props approved beyond that.');
      L.push('');
    }
  }
  const layouts = Object.entries(patterns.layouts ?? {}).filter(([, v]) => isApproved(v));
  if (layouts.length) {
    L.push('## Page layouts', '', 'A new page uses one of these arrangements of the layout parts. Another arrangement needs design.', '',
      '| Layout | Structure | Example | Figma |', '| --- | --- | --- | --- |');
    for (const [sig, v] of layouts) L.push(`| ${cell(v.name ?? layoutName(v))} | \`${cell(sig)}\` | ${(v.examples ?? []).slice(0, 2).map((e) => `\`${cell(e)}\``).join(', ') || '—'} | ${url(v) ? `[Frame](${url(v)})` : '—'} |`);
    L.push('');
  }
  return L.join('\n');
}

/** A /kyma override comment: "/kyma override [File.tsx|all]: reason". */
export function parseOverride(body) {
  const m = String(body ?? '').match(/^\/kyma override(?:\s+([\w./-]+\.[jt]sx|all))?\s*[:\-—]\s*([\s\S]+)$/m);
  if (!m) return null;
  // Studio adds "Follow up by 2026-12-15, owner Panos." on its own line (d-08).
  let reason = m[2].trim(), followUpBy = null, owner = null;
  const f = reason.match(/\n\s*Follow up by (\d{4}-\d{2}-\d{2})(?:,\s*owner\s+([^.\n]+))?\.?\s*$/i);
  if (f) { reason = reason.slice(0, f.index).trim(); followUpBy = f[1]; owner = f[2]?.trim() ?? null; }
  return { file: !m[1] || m[1] === 'all' ? null : m[1], reason, ...(followUpBy ? { followUpBy, owner } : {}) };
}
export const MIN_REASON = 20; // placeholder (open question 27)

/**
 * overrides: [{ by: login, reason, file|null, at }] from PR comments; author: the PR's author.
 * Returns the accepted ones, and the refused ones with why (so the comment can say so).
 */
export function acceptOverrides(overrides, patterns, { author, now = new Date() } = {}) {
  const { all } = decidersToday(patterns, now);
  const logins = new Map(all.map((d) => [d.github?.toLowerCase(), d]));
  const ok = [], refused = [];
  for (const o of overrides) {
    const d = logins.get(String(o.by).toLowerCase());
    if (!d) refused.push({ ...o, why: `${o.by} cannot override: only ${all.map((x) => x.name).join(' or ')} can today` });
    else if (author && String(o.by).toLowerCase() === String(author).toLowerCase()) refused.push({ ...o, why: 'the PR\'s author cannot override their own PR' });
    else if (o.reason.length < MIN_REASON) refused.push({ ...o, why: `the reason needs at least ${MIN_REASON} characters` });
    else ok.push({ ...o, name: d.name });
  }
  return { ok, refused };
}

/**
 * The whole check. files: [{ path (repo-relative), facts, changed: Set|'all', baseLayout? }].
 * designed: [{ name, frames: [names], files: [paths], driftClean: boolean|null }].
 */
export function guard(files, patterns, { designed = [], overrides = [], author = null, commit = '', now = new Date(), followUpDays = 14, kymaChanged = false, prNumber = null } = {}) {
  const { ok: accepted, refused } = acceptOverrides(overrides, patterns, { author, now });
  const rows = [];
  for (const f of files) {
    // A part renders raw elements by design; what matters is that its rendered output changed at all.
    const j = f.isPart ? partChange(f) : judgeFile(f.facts, patterns, f.changed, { baseLayout: f.baseLayout });
    // Appearance (docs/host-patterns.md): off-system colours block; the rest of `host check` are notes.
    for (const a of f.appearance ?? []) {
      if (BLOCKING_APPEARANCE.has(a.rule)) j.uses.push({ part: 'Appearance', kind: 'appearance', ok: false, why: `Appearance: ${a.message}`, fix: a.fix, lines: [a.line] });
    }
    const notes = (f.appearance ?? []).filter((a) => !BLOCKING_APPEARANCE.has(a.rule)).map((a) => ({ line: a.line, message: a.message, fix: a.fix, area: a.area }));
    const lines = [...new Set([...j.uses.flatMap((u) => u.lines), ...(j.layout ? [] : [])])].sort((a, b) => a - b);
    if (!j.uses.length && !j.layout && !notes.length) continue; // no UI on the changed lines
    // Frames linked for a pull request cover that pull request only; a handoff's frames cover the file.
    const work = designed.find((w) => (w.files ?? []).includes(f.path) && (w.pr == null || w.pr === prNumber));
    // Named capabilities first ("Table: column resizing"), then hand-built parts, layouts, then raw props.
    const RANK = { drift: 0, 'drift-stale': 0, 'drift-unchecked': 0, 'part-change': 0, capability: 0, 'hand-built': 1, appearance: 2, composition: 3, prop: 4 };
    const missing = [...j.uses.filter((u) => !u.ok).sort((a, b) => (RANK[a.kind] ?? 2) - (RANK[b.kind] ?? 2)).map((u) => u.why), ...(j.layout && !j.layout.ok ? [j.layout.why] : [])]
      .sort((a, b) => (/^Page layout/.test(a) ? 2 : 0) - (/^Page layout/.test(b) ? 2 : 0));
    const flag = f.facts.flagged ? 'Behind a feature flag: still checked. ' : '';
    // What Studio needs to act on a row: each missing thing as data, and the changed code it is on.
    const items = [...j.uses.filter((u) => !u.ok).map(({ kind, part, capability, prop, why, fix, lines: ls }) => ({ kind, part, capability: capability ?? null, prop: prop ?? null, why, ...(fix ? { fix } : {}), lines: ls })),
      ...(j.layout && !j.layout.ok ? [{ kind: 'layout', signature: j.layout.signature, why: j.layout.why, lines: [] }] : [])];
    const src = f.source?.split('\n') ?? [];
    const code = [...new Set(items.flatMap((i) => i.lines))].sort((a, b) => a - b).slice(0, 8).map((l) => ({ line: l, text: (src[l - 1] ?? '').trim().slice(0, 160) }));
    const row = { file: f.path, lines: lines.length ? lines : [1], missing, items, code, notes };
    // Designed clears what a design answers (behaviour, layout, a shared part's change), never appearance:
    // designed means designed in Figma and built with the system's tokens (docs/host-patterns.md).
    // Linked frames count once Kyma checked them against this code (host drift-check): clean, and the
    // file unchanged since. Until then the work is not designed yet; what is wrong is said plainly.
    const d = work?.drift ?? (work?.driftClean != null ? { clean: work.driftClean } : null);
    const checked = work && d?.clean === true && (!d.files?.[f.path] || !f.blob || d.files[f.path] === f.blob);
    if (work && !checked) {
      const names = work.frames.join(', ');
      const kind = !d ? 'drift-unchecked' : d.clean === false ? 'drift' : 'drift-stale';
      const why = kind === 'drift-unchecked' ? `The Figma frame${work.frames.length > 1 ? 's' : ''} ${names} ${work.frames.length > 1 ? 'are' : 'is'} linked but not yet checked against the code`
        : kind === 'drift' ? `The Figma frames and the code differ: ${(d.findings?.[0]?.message ?? 'see the drift check').replace(/\.$/, '')}${(d.findings?.length ?? 0) > 1 ? ` (and ${d.findings.length - 1} more)` : ''}`
        : 'The code changed after it was checked against the Figma frames';
      const item = { kind, why, lines: [], findings: d?.findings ?? [] };
      items.unshift(item); missing.unshift(why);
    }
    if (work && checked) {
      const frames = `the Figma frame${work.frames.length > 1 ? 's' : ''} ${work.frames.join(', ')}`;
      const looks = items.filter((i) => i.kind === 'appearance');
      if (!looks.length) Object.assign(row, { status: 'designed', why: `Designed in ${frames}.`, figma: work.urls ?? [] });
      else {
        row.items = looks; row.missing = looks.map((i) => i.why);
        row.lines = [...new Set(looks.flatMap((i) => i.lines))].sort((a, b) => a - b);
        const o = accepted.find((x) => !x.file || x.file === f.path || f.path.endsWith(`/${x.file}`));
        const first = `Designed in ${frames}, but ${looks[0].why.replace(/^Appearance: /, 'its appearance: ')}${looks.length > 1 ? ` (and ${looks.length - 1} more)` : ''}.`;
        if (o) Object.assign(row, { status: 'overridden', why: `${first} Overridden by ${o.name}: "${o.reason}"`, override: o, figma: work.urls ?? [] });
        else Object.assign(row, { status: 'needs-design', why: first, figma: work.urls ?? [] });
      }
    } else if (missing.length) {
      const why = [...new Set(items.flatMap((i) => i.lines))].sort((a, b) => a - b);
      if (why.length) row.lines = why; // the lines that need design, not every changed line
      const o = accepted.find((x) => !x.file || x.file === f.path || f.path.endsWith(`/${x.file}`));
      const first = missing[0] + (missing.length > 1 ? ` (and ${missing.length - 1} more)` : '') + '.';
      if (o) {
        const due = o.followUpBy ? new Date(`${o.followUpBy}T12:00:00Z`).toISOString() : new Date(new Date(o.at ?? now).getTime() + followUpDays * 864e5).toISOString();
        const owner = o.owner ?? decidersToday(patterns, now).designer?.name ?? o.name;
        Object.assign(row, { status: 'overridden', why: `${flag}${first} Overridden by ${o.name}: "${o.reason}" Follow up by ${shortDate(due)}, owner ${owner}.`, override: { ...o, followUpBy: due, owner } });
      } else Object.assign(row, { status: 'needs-design', why: `${flag}${first}` });
      if (work) row.figma = work.urls ?? [];
    } else {
      const parts = {};
      for (const u of j.uses) if (u.ok) { (parts[u.part] ??= { caps: new Set(), note: u.note }); if (u.capability) parts[u.part].caps.add(u.capability); if (u.note) parts[u.part].note = u.note; }
      // Say what matters to a reader: the page layout and the parts with behaviour, not every part used.
      const telling = Object.entries(parts).filter(([p, v]) => v.caps.size || /Table|Grid|List/.test(p));
      const shown = telling.length ? telling : Object.entries(parts).slice(0, 2);
      const bits = shown.map(([p, v]) => `${p}${v.caps.size ? ` with ${[...v.caps].join(' and ')}` : ''}`);
      if (j.layout?.ok) bits.unshift(j.layout.name);
      const note = (j.layout?.ok && j.layout.note) || Object.values(parts).find((v) => v.note)?.note || 'approved';
      const frames = [...new Set([j.layout?.figma?.url, ...j.uses.filter((u) => u.ok).map((u) => u.figma?.url)].filter(Boolean))];
      Object.assign(row, { status: 'approved', why: `${flag}${bits.join('; ')}, ${note}.`, figma: frames });
    }
    rows.push(row);
  }
  // A pull request that changes the check's own files (approved patterns, the guard) needs the designer.
  // The designer (or her stand-in) opening it is the approval itself: Studio's Install opens these.
  const authorDecides = author && decidersToday(patterns, now).all.some((d) => d.github?.toLowerCase() === String(author).toLowerCase());
  if (kymaChanged && authorDecides) {
    rows.push({ file: '.kyma/patterns.json', lines: [1], missing: [], status: 'approved', why: `Approved patterns, changed by ${decidersToday(patterns, now).all.find((d) => d.github?.toLowerCase() === String(author).toLowerCase()).name}.` });
  } else if (kymaChanged) {
    const o = accepted.find((x) => !x.file || x.file === '.kyma');
    rows.push(o ? { file: '.kyma/patterns.json', lines: [1], missing: [], status: 'overridden', why: `Changes the design check itself. Overridden by ${o.name}: "${o.reason}"`, override: o }
      : { file: '.kyma/patterns.json', lines: [1], missing: ['The design check\'s own files changed: approved patterns change in Kyma Studio'], status: 'needs-design', why: 'Changes the design check itself: approved patterns change in Kyma Studio, then are installed again.' });
  }
  const blocking = rows.filter((r) => r.status === 'needs-design');
  return { rows, blocking: blocking.length, passed: !blocking.length, refused, commit, asOf: patterns.asOf ?? null, deciders: decidersToday(patterns, now) };
}

// ---------- the PR comment (d-01 to d-05, d-09, d-10) ----------
export const MARKER = '<!-- kyma-guard -->';
export function resultData(r) {
  return { commit: r.commit, asOf: r.asOf, passed: r.passed, blocking: r.blocking,
    rows: r.rows.map(({ file, status, why, lines, missing, items, code, override, notes, figma }) => ({ file, status, why, lines: [...lines], missing, items: items ?? [], code: code ?? [], override: override ?? null, notes: notes ?? [], figma: figma ?? [] })),
    refused: r.refused.map(({ by, why, file }) => ({ by, why, file })), ask: r.deciders.ask?.name ?? null };
}
/** A "This is wrong" report (d-04): "/kyma wrong File.tsx: what the check got wrong". */
export function parseWrong(body) {
  const m = String(body ?? '').match(/^\/kyma wrong(?:\s+([\w./-]+\.[jt]sx|all))?\s*[:\-—]\s*([\s\S]+)$/m);
  return m ? { file: !m[1] || m[1] === 'all' ? null : m[1], text: m[2].trim() } : null;
}
/** The result a guard comment carries, or null. */
export function readResult(body) {
  const m = String(body ?? '').match(/<!-- kyma-guard-result ([A-Za-z0-9+/=]+) -->/);
  try { return m ? JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) : null; } catch { return null; }
}
const LABEL = { 'needs-design': '🟠 Needs design', approved: '✅ Approved pattern', designed: '✅ Designed', overridden: '🟣 Overridden' };
const ORDER = { 'needs-design': 0, overridden: 1, designed: 2, approved: 3 };
function ranges(lines) {
  const out = []; let s = null, p = null;
  for (const l of lines) { if (s === null) s = p = l; else if (l === p + 1) p = l; else { out.push([s, p]); s = p = l; } }
  if (s !== null) out.push([s, p]);
  return out;
}
export function commentMarkdown(result, { repoUrl = null, sha = null, patternsUrl = null, wrongUrl = null } = {}) {
  const link = (file, [a, b]) => (repoUrl && sha ? `[${a === b ? a : `${a}–${b}`}](${repoUrl}/blob/${sha}/${file}#L${a}${a === b ? '' : `-L${b}`})` : (a === b ? `${a}` : `${a}–${b}`));
  const name = (r) => `\`${path.basename(r.file)}\``;
  const ask = result.deciders.ask;
  const askName = ask ? (ask.github ? `@${ask.github}` : ask.name) : 'the designer';
  const n = result.blocking;
  const L = [MARKER, `**Design check: ${n ? `${n} file${n > 1 ? 's' : ''} need${n > 1 ? '' : 's'} design` : 'passed'}**`, '',
    `This checks that new UI was designed, or uses a pattern the designer approved. ${patternsUrl ? `[What's a pattern?](${patternsUrl})` : ''}`.trim(), ''];
  if (!result.rows.length) L.push('No UI changed in this pull request.', '');
  else {
    L.push('| Status | File | Why | Changed lines |', '| --- | --- | --- | --- |');
    for (const r of [...result.rows].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.file.localeCompare(b.file))) {
      const why = r.why.replace(/\|/g, '\\|') + (r.figma?.length ? ` ${r.figma.map((u, i) => `[Figma${r.figma.length > 1 ? ` ${i + 1}` : ''}](${u})`).join(' ')}` : '');
      L.push(`| ${LABEL[r.status]} | ${name(r)} | ${why} | ${ranges(r.lines).map((x) => link(r.file, x)).join(', ')} |`);
    }
    L.push('');
  }
  const notes = result.rows.flatMap((r) => (r.notes ?? []).map((x) => ({ ...x, file: r.file })));
  if (notes.length) {
    L.push('<details><summary>Also noticed (not blocking)</summary>', '');
    for (const x of notes.slice(0, 12)) L.push(`- ${name(x)}:${x.line} ${x.message}. ${x.fix ?? ''}`.trim());
    if (notes.length > 12) L.push(`- and ${notes.length - 12} more.`);
    L.push('', '</details>', '');
  }
  for (const r of result.rows.filter((x) => x.status === 'needs-design')) {
    // Every reason, each with what fixes it; a single reason keeps the short form.
    const fixOf = (it) => (it.kind === 'appearance' ? `${it.fix ?? 'Use the system\'s tokens'}, or ask ${askName} to override.`
      : it.kind === 'drift-unchecked' ? `${askName} checks the frames against the code in Kyma Studio (Check against Figma).`
      : it.kind === 'drift' ? `Change the code or the frames so they match, then check again; or ask ${askName} to override.`
      : it.kind === 'drift-stale' ? `${askName} checks the frames against the new code in Kyma Studio.`
      : it.kind === 'part-change' ? `Undo the change to the part, or have it designed: ${askName} links the Figma frames, or overrides.`
      : it.kind === 'hand-built' ? `Use the part instead, or ask ${askName} to override.`
      : `Remove or replace it, or ask ${askName} to approve it as a pattern, or to override.`);
    const items = r.items?.length ? r.items : r.missing.map((why) => ({ why, kind: 'capability' }));
    if (items.length === 1) L.push(`**${name(r)}: ${items[0].why}.**`, fixOf(items[0]), '');
    else {
      L.push(`**${name(r)} needs design for ${items.length} reasons:**`);
      items.forEach((it, i) => L.push(`${i + 1}. ${it.why}. ${fixOf(it)}`));
      L.push('');
    }
  }
  if (n) {
    L.push(`Urgent fix? Ask ${askName} to override; it takes one sentence.`);
    L.push(`${ask?.name ?? 'The designer'} overrides with a comment: \`/kyma override <File.tsx or all>: <why this can merge without design>\`.`);
    L.push(wrongUrl ? `Is this wrong? [This is wrong](${wrongUrl}): it goes to the designer and does not unblock the PR.`
      : 'Is this wrong? Comment `/kyma wrong <File.tsx>: <what the check got wrong>`. It goes to the designer and does not unblock the PR.');
    L.push('');
  }
  for (const x of result.refused) L.push(`> Override by @${x.by} not accepted: ${x.why}.`);
  if (result.refused.length) L.push('');
  L.push(`<sub>Checked ${String(result.commit).slice(0, 7) || 'this commit'} against approved patterns as of ${result.asOf ? shortDate(result.asOf) : 'today'}.</sub>`);
  // The same result as data, for Kyma Studio's Design check (base64: the JSON may contain "-->").
  L.push('', `<!-- kyma-guard-result ${Buffer.from(JSON.stringify(resultData(result))).toString('base64')} -->`);
  return L.join('\n');
}

// ---------- seeding the registry from a codebase ----------
// In a codebase that already ships, approving a pattern answers one question: may new code repeat this
// without asking a designer? A convention may; an accident should not spread. So every pattern the scan
// finds carries evidence of how established it is, and a tier (decided 14 Dec 2026):
//   established  declared by the part (a value in its variant list), or spread: in 5+ files and 10%+ of
//                the part's uses, and, where the history is long enough to tell, used for 60+ days by 2+
//                people. Approved automatically ("established in code"); the designer can remove it.
//   emerging     repeated, but not (yet) established. Proposed: the designer decides.
//   one-off      in a single file. Not a pattern: an exception. The code stays; new use needs design.
// Repetition is counted in files, not uses (one list renders a part many times), against the element's
// own spread: the share of files using Button that also use Button.textAlignLeft. Per value for props that take a set of
// values (Paragraph.variant "small" 305 times, "extra-extra-small" 3 times).
export const TIER_RULE = { establishedFiles: 5, establishedShare: 0.1, minAgeDays: 60, minAuthors: 2, minCommits: 50 };
const DAY = 86400000;
/** The tier of a piece of evidence; history: whether age and authors can be judged. */
export function tierOf(ev, rule = TIER_RULE, { history = false, now = new Date() } = {}) {
  if (ev.declared) return 'established';
  if (ev.files <= 1) return 'one-off';
  const spread = ev.files >= rule.establishedFiles && (ev.share ?? 1) >= rule.establishedShare;
  const age = ev.firstUsed ? (+now - +new Date(ev.firstUsed)) / DAY : null;
  const settled = !history || age === null || (age >= rule.minAgeDays && (ev.authors ?? 0) >= rule.minAuthors);
  return spread && settled ? 'established' : 'emerging';
}
/** Why, in words for the designer: "In 12 files, 34% of Buttons; used since 3 Mar 2025 by 4 people". */
export function tierWhy(ev, tier, { part = null, rule = TIER_RULE, history = false, now = new Date() } = {}) {
  if (ev.declared) return `Declared by ${part ?? 'the part'}${ev.files ? `, in ${ev.files} file${ev.files > 1 ? 's' : ''}` : ', not used yet'}`;
  const where = `In ${ev.files} file${ev.files > 1 ? 's' : ''}${ev.share != null ? `, ${Math.round(ev.share * 100)}% of the files using ${ev.of ?? part}` : ''}`;
  const when = ev.firstUsed ? `; used since ${shortDate(ev.firstUsed)} by ${ev.authors} ${ev.authors > 1 ? 'people' : 'person'}` : '';
  if (tier === 'one-off') return `${where}: a one-off`;
  if (tier === 'established') return `${where}${when}`;
  const short = [];
  if (ev.files < rule.establishedFiles) short.push(`fewer than ${rule.establishedFiles} files`);
  if (ev.share != null && ev.share < rule.establishedShare) short.push(`under ${Math.round(rule.establishedShare * 100)}%`);
  if (history && ev.firstUsed && (ev.authors ?? 0) < rule.minAuthors) short.push(`one person`);
  if (history && ev.firstUsed && (+now - +new Date(ev.firstUsed)) / DAY < rule.minAgeDays) short.push(`newer than ${rule.minAgeDays} days`);
  return `${where}${when}${short.length ? `: ${short.join(', ')}` : ''}`;
}
/** The values a part declares for a prop: its variant lists whose name holds the prop's name. */
export function declaredValues(lists, prop) {
  const n = prop.toLowerCase();
  const out = new Set();
  for (const [name, values] of Object.entries(lists ?? {})) if (name.toLowerCase().includes(n)) for (const v of values) out.add(String(v));
  return out;
}
const isBool = (v) => v === 'true' || v === 'false';

/**
 * Everything the code already uses, with evidence and a tier: per part, the capabilities, props (and
 * their values) and compositions found; and every page layout with its example files.
 *   declared: { [part]: { [variant list name]: values } } from the host profile (scan.js)
 *   blame:    (file) => [, { author, time }] per line (1-based), or null; used when history allows
 *   history:  { commits, authors } of the host repo: age and authors count only with enough commits
 */
export function seedPatterns(allFacts, { host, parts, layoutElements, rawElements = {}, deciders = [], approveAll = false, by = null, at = new Date().toISOString(),
  root = '', declared = {}, blame = null, history = null, rule = TIER_RULE, now = new Date(at) }) {
  const byElement = new Map();
  for (const [part, els] of Object.entries(parts)) for (const e of els) byElement.set(e, part);
  const useHistory = !!blame && (history?.commits ?? 0) >= rule.minCommits;
  const out = { version: 2, host, asOf: at, deciders, layoutElements, rawElements, tierRule: rule,
    history: history ? { ...history, judged: useHistory } : null, parts: {}, layouts: {} };
  for (const [part, els] of Object.entries(parts)) out.parts[part] = { elements: els, capabilities: {}, props: {}, compositions: [] };
  const ex = (f) => path.relative(root, f.file);
  const bucket = () => ({ uses: 0, files: new Set(), lines: [], example: null });
  const hit = (b, f, line) => { b.uses++; b.files.add(f.file); b.lines.push([f.file, line]); b.example ??= ex(f); };
  const partUse = {}, elUse = {}, caps = {}, props = {}, layouts = {};
  for (const f of allFacts) {
    for (const el of f.elements) {
      const part = byElement.get(el.tag);
      const capAt = (pp, cap, line) => hit(((caps[pp] ??= {})[cap] ??= bucket()), f, line);
      if (part) {
        hit((partUse[part] ??= bucket()), f, el.line);
        hit((elUse[el.tag] ??= bucket()), f, el.line);
        for (const pr of el.props) {
          const c = classifyProp(el.tag, pr.name, pr.value);
          if (c.kind === 'ignore') continue;
          if (c.kind === 'capability') { capAt(part, c.capability, pr.line); continue; }
          const key = `${el.tag}.${pr.name}`;
          const b = (props[key] ??= { ...bucket(), part, tag: el.tag, name: pr.name, values: {} });
          hit(b, f, pr.line);
          if (pr.literal) hit((b.values[pr.value] ??= bucket()), f, pr.line);
        }
      }
      if (/^[A-Z]/.test(el.tag)) {
        const hostTag = el.ancestors.filter((a) => byElement.has(a) && collectionLike(a)).pop();
        const cap = capabilityOfChild(el.tag);
        if (cap && hostTag && byElement.get(hostTag) !== part) capAt(byElement.get(hostTag), cap, el.line);
        else if (cap && part && collectionLike(el.tag) && /Menu/.test(el.tag)) capAt(part, cap, el.line);
        else if (!part && hostTag && el.parent === hostTag) { const C = out.parts[byElement.get(hostTag)].compositions; if (!C.includes(`${hostTag}>${el.tag}`)) C.push(`${hostTag}>${el.tag}`); }
      }
    }
    if (f.layout) { const L = (layouts[f.layout] ??= bucket()); hit(L, f, 1); }
  }

  // Evidence, tier and status.
  const blamed = new Map();
  const who = (file, line) => { if (!blamed.has(file)) blamed.set(file, blame(file) ?? []); return blamed.get(file)[line] ?? null; };
  // share: of the files that use the element (or, for a capability, the part), how many use this.
  const evidence = (b, { part = null, of = null, declared: dec = false } = {}) => {
    const ev = { files: b.files.size, uses: b.uses };
    const base = of ?? (part ? partUse[part] : null);
    if (base?.files.size) { ev.share = Math.round((b.files.size / base.files.size) * 1000) / 1000; ev.of = of ? b.of : part; }
    if (dec) ev.declared = true;
    if (useHistory && b.lines.length) {
      const people = new Set(); let first = Infinity;
      for (const [file, line] of b.lines) { const x = who(file, line); if (x) { people.add(x.author); first = Math.min(first, x.time); } }
      if (people.size) { ev.firstUsed = new Date(first * 1000).toISOString().slice(0, 10); ev.authors = people.size; }
    }
    ev.tier = tierOf(ev, rule, { history: useHistory, now });
    ev.why = tierWhy(ev, ev.tier, { part, rule, history: useHistory, now });
    return ev;
  };
  const status = (ev) => (approveAll ? { status: 'approved', approvedBy: by, approvedAt: at, source: 'existing code' }
    : ev.tier === 'established' ? { status: 'approved', auto: true, approvedBy: 'Kyma', approvedAt: at, source: 'established in code' }
    : ev.tier === 'one-off' ? { status: 'exception', auto: true }
    : { status: 'proposed' });
  for (const [part, C] of Object.entries(caps)) for (const [cap, b] of Object.entries(C)) {
    const ev = evidence(b, { part });
    out.parts[part].capabilities[cap] = { ...status(ev), example: b.example, uses: b.uses, evidence: ev };
  }
  for (const [key, b] of Object.entries(props)) {
    const dec = declaredValues(declared[b.part], b.name);
    const lits = Object.keys(b.values);
    // Values count for props that take a set of them: declared by the part, or a few repeated words
    // (not copy like label="Save", not booleans).
    const enumLike = dec.size > 0 || (lits.length > 0 && lits.length <= 12 && !lits.every(isBool) && b.lines.length / lits.length >= 3);
    b.of = b.tag;
    const ev = evidence(b, { part: b.part, of: elUse[b.tag], declared: dec.size > 0 });
    const entry = { ...status(ev), example: b.example, uses: b.uses, evidence: ev };
    if (enumLike) {
      entry.values = {};
      for (const v of [...new Set([...lits, ...dec])].sort()) {
        const vb = b.values[v] ?? bucket();
        vb.of = b.tag;
        const vev = evidence(vb, { part: b.part, of: elUse[b.tag], declared: dec.has(v) });
        entry.values[v] = { ...status(vev), ...(vb.example ? { example: vb.example } : {}), uses: vb.uses, evidence: vev };
      }
    }
    out.parts[b.part].props[key] = entry;
  }
  for (const [sig, b] of Object.entries(layouts)) {
    const ev = evidence(b);
    out.layouts[sig] = { ...status(ev), name: null, examples: [...b.files].slice(0, 3).map((f) => path.relative(root, f)), evidence: ev };
  }
  for (const P of Object.values(out.parts)) { P.props = Object.fromEntries(Object.entries(P.props).sort(([a], [b]) => a.localeCompare(b))); P.compositions.sort(); }
  for (const [part, P] of Object.entries(out.parts)) {
    if (partUse[part]) P.evidence = { files: partUse[part].files.size, uses: partUse[part].uses };
    if (!Object.keys(P.capabilities).length && !Object.keys(P.props).length && !partUse[part]) delete out.parts[part];
  }
  return out;
}

/** Git blame of one file, per line (1-based): { author, time }. Null when the file is not in git. */
export function gitBlame(root, rel) {
  let txt;
  try { txt = execFileSync('git', ['-C', root, 'blame', '--line-porcelain', '--', rel], { encoding: 'utf8', maxBuffer: 64e6, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
  const out = []; let line = 0, author = null, time = 0;
  for (const l of txt.split('\n')) {
    const h = l.match(/^[0-9a-f]{40} \d+ (\d+)/);
    if (h) { line = +h[1]; continue; }
    if (l.startsWith('author-mail ')) author = l.slice(12).trim();
    else if (l.startsWith('author-time ')) time = +l.slice(12);
    else if (l.startsWith('\t')) out[line] = { author, time };
  }
  return out;
}
/** How much history the host repo has: age and authors are judged only with enough of it. */
export function gitHistory(root) {
  try {
    const commits = +execFileSync('git', ['-C', root, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim();
    const authors = execFileSync('git', ['-C', root, 'log', '--format=%ae'], { encoding: 'utf8', maxBuffer: 64e6 }).split('\n').filter(Boolean);
    return { commits, authors: new Set(authors).size };
  } catch { return null; }
}

// ---------- git ----------
export function changedFiles(root, base) {
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 64e6 });
  const mergeBase = git('merge-base', base, 'HEAD').trim();
  const out = new Map();
  let file = null;
  for (const l of git('diff', '-U0', '--no-color', mergeBase, '--', '*.tsx', '*.jsx').split('\n')) {
    if (l.startsWith('+++ ')) { file = l.slice(4) === '/dev/null' ? null : l.slice(6); if (file) out.set(file, out.get(file) ?? new Set()); continue; }
    const m = l.match(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/);
    if (m && file) { const s = +m[1], n = m[2] === undefined ? 1 : +m[2]; for (let i = s; i < s + n; i++) out.get(file).add(i); }
  }
  for (const f of git('ls-files', '--others', '--exclude-standard', '--', '*.tsx', '*.jsx').split('\n').filter(Boolean)) out.set(f, 'all');
  for (const [f, v] of out) if (v !== 'all' && !v.size) out.delete(f);
  const baseSrc = (f) => { try { return execFileSync('git', ['-C', root, 'show', `${mergeBase}:${f}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64e6 }); } catch { return null; } };
  return { mergeBase, files: out, baseSrc };
}

/** Facts for every changed file, with the base version's layout so an unchanged layout is not judged. */
/** `host check`'s findings on the changed lines, for the appearance part of a pattern. */
export function appearanceOf(rel, src, changed, host, { isPart = false } = {}) {
  if (!host?.profile) return [];
  const voice = voiceNouns(host.voiceMd ?? '');
  const all = checkSource(rel, src, { profile: host.profile, map: host.map ?? {}, voice, isPrimitive: isPart });
  return all.filter((f) => f.area === 'system' && f.rule !== 'raw-element' && (changed === 'all' || changed.has(f.line)))
    .map(({ line, rule, area, message, fix, severity }) => ({ line, rule, area, message, fix, severity }));
}
/** Git's blob id for a file's content: a drift check records it, so the guard knows the code it checked. */
export function blobSha(src) {
  const buf = Buffer.from(src, 'utf8');
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

export function prepare(root, base, patterns, host = null) {
  const { files, baseSrc } = changedFiles(root, base);
  const out = [];
  for (const [rel, changed] of files) {
    // A part (a primitive file) is judged differently: what it renders is shared by every page.
    const isPart = !!patterns.componentsDir && rel.startsWith(`${patterns.componentsDir.replace(/\/$/, '')}/`);
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue;
    const f = facts(abs, fs.readFileSync(abs, 'utf8'), { layoutElements: patterns.layoutElements ?? [] });
    const before = baseSrc(rel);
    const baseLayout = before == null ? undefined : facts(abs, before, { layoutElements: patterns.layoutElements ?? [] }).layout;
    // A new file: every line is new, and its layout is judged.
    const source = fs.readFileSync(abs, 'utf8');
    const ch = before == null ? 'all' : changed;
    out.push({ path: rel, facts: f, source, blob: blobSha(source), changed: ch, baseLayout: before == null ? null : baseLayout, isPart, appearance: appearanceOf(rel, source, ch, host, { isPart }) });
  }
  return out;
}

// ---------- GitHub Actions entry: node .kyma/guard.mjs ci ----------
async function gh(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, { method, headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`GitHub ${method} ${url}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}
async function ci() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const pr = event.pull_request ?? (event.issue?.pull_request ? await gh(event.issue.pull_request.url) : null);
  if (!pr) { console.log('Not a pull request: nothing to check.'); return; }
  const api = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}`;
  // Approved patterns and designed work come from the base branch, never from the pull request:
  // otherwise a pull request could approve its own pattern.
  try { execFileSync('git', ['-C', root, 'fetch', '--no-tags', '-q', 'origin', `${pr.base.ref}:refs/remotes/origin/${pr.base.ref}`], { stdio: 'ignore' }); } catch { /* already there */ }
  const fromBase = (name, fallback) => {
    try { return JSON.parse(execFileSync('git', ['-C', root, 'show', `origin/${pr.base.ref}:.kyma/${name}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); }
    catch { return fs.existsSync(path.join(here, name)) ? (fallback ?? JSON.parse(fs.readFileSync(path.join(here, name), 'utf8'))) : fallback ?? {}; }
  };
  const patterns = fromBase('patterns.json');
  const figma = fromBase('figma.json', {});
  const host = { profile: fromBase('host.json', null), map: fromBase('map.json', {}) };
  try { host.voiceMd = execFileSync('git', ['-C', root, 'show', `origin/${pr.base.ref}:.kyma/voice.md`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { host.voiceMd = ''; }
  // The pull request that first installs the check has nothing on the base branch to compare against.
  let installedOnBase = true;
  try { execFileSync('git', ['-C', root, 'cat-file', '-e', `origin/${pr.base.ref}:.kyma/patterns.json`], { stdio: 'ignore' }); } catch { installedOnBase = false; }
  let touchesKyma = false;
  // Only the files that hold approvals: changing the guard's own code, like the workflow, is a matter for
  // code review (protect .kyma/ and .github/ with CODEOWNERS).
  if (installedOnBase) try { touchesKyma = execFileSync('git', ['-C', root, 'diff', '--name-only', `origin/${pr.base.ref}...HEAD`, '--', '.kyma/patterns.json', '.kyma/figma.json'], { encoding: 'utf8' }).trim().length > 0; } catch { /* first install */ }
  const designed = Object.entries(figma.work ?? {}).map(([name, w]) => ({ name, frames: Object.keys(w.frames ?? {}), urls: w.urls ?? [], files: w.files ?? [], driftClean: w.driftClean ?? null, drift: w.drift ?? null, pr: w.pr ?? null }));
  const files = prepare(root, `origin/${pr.base.ref}`, patterns, host);
  const comments = [];
  for (let page = 1; page < 20; page++) { const c = await gh(`${api}/issues/${pr.number}/comments?per_page=100&page=${page}`); comments.push(...c); if (c.length < 100) break; }
  // Overrides come from conversation comments and from reviews (Files changed → Review changes).
  const reviews = [];
  for (let page = 1; page < 20; page++) { const r = await gh(`${api}/pulls/${pr.number}/reviews?per_page=100&page=${page}`); if (!Array.isArray(r)) break; reviews.push(...r); if (r.length < 100) break; }
  const overrides = [...comments.map((c) => ({ body: c.body, by: c.user.login, at: c.created_at })), ...reviews.map((r) => ({ body: r.body, by: r.user.login, at: r.submitted_at }))]
    .map((c) => { const o = parseOverride(c.body); return o && { ...o, by: c.by, at: c.at }; }).filter(Boolean);
  const result = guard(files, patterns, { designed, overrides, author: pr.user.login, commit: pr.head.sha, kymaChanged: touchesKyma, prNumber: pr.number });
  const repoUrl = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}`;
  const md = commentMarkdown(result, { repoUrl, sha: pr.head.sha, patternsUrl: patterns.patternsUrl ?? `${repoUrl}/blob/${pr.base.ref}/.kyma/PATTERNS.md` });
  // The status is what branch protection reads, so a comment GitHub refuses (permissions, a fork) never
  // stops it: the result also goes to the job summary.
  const mine = comments.find((c) => c.body?.startsWith(MARKER));
  let commentError = null;
  try {
    if (mine) await gh(`${api}/issues/comments/${mine.id}`, { method: 'PATCH', body: { body: md } });
    else await gh(`${api}/issues/${pr.number}/comments`, { method: 'POST', body: { body: md } });
  } catch (e) { commentError = e; console.error(`The comment could not be posted (${e.message.split(':').slice(0, 2).join(':')}). Give the workflow pull-requests: write.`); }
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.replace(MARKER, '') + '\n');
  fs.writeFileSync(path.join(root, 'kyma-guard.json'), JSON.stringify(result, (k, v) => (v instanceof Set ? [...v] : v), 2));
  // The required check is this commit status, not the job: a run started by an override comment runs on
  // the default branch, and only a status on the PR's head commit reaches the PR.
  const n = result.blocking;
  await gh(`${api}/statuses/${pr.head.sha}`, { method: 'POST', body: {
    context: STATUS_CONTEXT, state: result.passed ? 'success' : 'failure',
    description: result.passed ? (result.rows.some((r) => r.status === 'overridden') ? 'Passed, with an override' : 'Designed, or approved patterns only') : `${n} file${n > 1 ? 's' : ''} need${n > 1 ? '' : 's'} design`,
    target_url: `${repoUrl}/pull/${pr.number}`,
  } });
  console.log(md.replace(MARKER, ''));
  if (commentError) process.exitCode = 2;
}
export const STATUS_CONTEXT = 'Kyma / Design check';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === 'ci') {
  ci().catch((e) => { console.error(`✖ ${e.message}`); process.exitCode = 2; });
}
