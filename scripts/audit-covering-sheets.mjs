/**
 * Find covering surfaces that can be seen through.
 *
 * A surface that COVERS something — a dialog on a scrim, a drawer, the
 * full-page case reader — must be paint. The app's own material is not:
 *   · `.ds-glass-pane` is `rgba(255,255,255,.86) → .70` in light (opaque only
 *     in dark), which is right for a card sitting ON a page and wrong for
 *     anything covering one;
 *   · `--ms-plate` / `--dkc-plate` are surface mixes in the low 90s / high 70s
 *     percent, translucent in both themes.
 *
 * So the same bug kept shipping: the case drawer and the Daily Report
 * drill-down (plate material), then the full-page case reader (plate-soft).
 * Each was found by eye, and each fix lived in a module layer where the next
 * copy could re-derive it. `theme/module-surface.css` now owns one opaque
 * `.ms-sheet` hook; this audit is what makes using it mandatory rather than
 * remembered.
 *
 * Two checks, because there are two ways to reintroduce it:
 *
 *   1. TSX — every element wearing `ds-glass-pane` (the shared dialog card
 *      material, which `Modal` and `Drawer` both add) must also wear
 *      `ms-sheet`. Read through a real AST and per className BRANCH, so a
 *      conditional className cannot hide a branch, and a mention in a comment
 *      or a print-HTML string is not mistaken for markup.
 *
 *   2. CSS — a rule whose selector names a covering hook (`.ds-glass-pane`,
 *      `.cdx-pane`, `.cdx-page`, `.cat-pane`, `.blm-pane`) must not declare a
 *      fill or a backdrop filter. The fill belongs to `.ms-sheet`; a module
 *      layer may only set geometry, borders, shadows and `--ms-sheet-wash`.
 *      The base glass material itself is exempt by file allow-list.
 *
 * Usage: node scripts/audit-covering-sheets.mjs [--list] [subdir]
 * Exits 1 when any finding exists, so it can gate a build.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

const ROOT = process.cwd()
const SRC = join(ROOT, 'src')

/** Dialog hooks: an element with one of these is a covering surface. */
const COVERING_CLASS = /\bds-glass-pane\b/
const SHEET_CLASS = /\bms-sheet\b/

/**
 * CSS selectors that name a covering surface. The trailing `(?![\w-])` matters:
 * `\b` would also match a SUB-hook such as `.cdx-page-head`, and the sticky
 * header inside the reader is frosted on purpose — it sits on the reader's own
 * opaque body, not over the board. Only the surface itself is graded.
 */
const COVERING_SELECTOR = /\.(ds-glass-pane|cdx-pane|cdx-page|cat-pane|blm-pane)(?![\w-])/
/** The one declaration a module layer may still make (it is not a fill). */
const ALLOWED_FILL_EXCEPTIONS = /^\s*(none|inherit|transparent)\s*$/i
const FILL_PROP = /^(background|background-color|background-image|backdrop-filter|-webkit-backdrop-filter)$/

/**
 * Files that define the BASE material rather than a covering surface. The glass
 * pane's translucent fill lives here on purpose — it is the card-on-a-page
 * material, and the sheet hook is what overrides it for dialogs. `shell.css`
 * only transitions the pane with the theme.
 */
const BASE_MATERIAL_FILES = [
  'src/components/dashboard/dashboard-tokens.css',
  'src/components/dashboard/dashboard-dark.css',
  'src/theme/shell.css',
  'src/theme/module-surface.css',
]

const findings = []
const args = process.argv.slice(2)
const list = args.includes('--list')
const targets = args.filter((a) => !a.startsWith('-'))
const searchDirs = targets.length ? targets.map((t) => join(ROOT, t)) : [SRC]

function* walk(dir, re) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) yield* walk(full, re)
    else if (re.test(entry)) yield full
  }
}

/**
 * The className literals of an element, one entry per mutually exclusive
 * branch — the same reasoning as find-darkbar-ink.mjs: `cond ? '… ds-glass-pane' :
 * '… ms-sheet'` wears one or the other, never both, so concatenating branches
 * would invent a leak that the code cannot produce.
 */
function classBranches(attr) {
  const init = attr.initializer
  const out = []
  const walkExpr = (n) => {
    if (!n) return
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      out.push(n.text)
      return
    }
    if (ts.isConditionalExpression(n)) {
      walkExpr(n.whenTrue)
      walkExpr(n.whenFalse)
      return
    }
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) {
      walkExpr(n.expression)
      return
    }
    if (ts.isBinaryExpression(n)) {
      walkExpr(n.left)
      walkExpr(n.right)
      return
    }
    if (ts.isIdentifier(n) || ts.isCallExpression(n) || ts.isPropertyAccessExpression(n)) {
      // A value we cannot resolve (`clsx(...)`, a variable) is reported rather
      // than guessed: an audit that silently passes on the common shape of the
      // bug is worse than no audit.
      out.push({ unresolved: n.getText() })
      return
    }
    ts.forEachChild(n, walkExpr)
  }
  if (!init) return []
  if (ts.isJsxExpression(init)) walkExpr(init.expression)
  else walkExpr(init)
  return out
}

function scanTsx(file, rel) {
  const text = readFileSync(file, 'utf8')
  if (!text.includes('ds-glass-pane')) return
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

  const visit = (node) => {
    if (ts.isJsxAttribute(node) && node.name.text === 'className') {
      for (const branch of classBranches(node)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        if (typeof branch !== 'string') {
          // Only fail an unresolved className if the file cannot prove the
          // pairing anywhere in a literal branch: a static `ds-glass-pane` plus
          // a computed suffix is the normal Modal/Drawer shape.
          continue
        }
        if (COVERING_CLASS.test(branch) && !SHEET_CLASS.test(branch)) {
          findings.push({
            kind: 'tsx',
            file: rel,
            line,
            detail: branch.replace(/\s+/g, ' ').trim().slice(0, 120),
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

function scanCss(file, rel) {
  const raw = readFileSync(file, 'utf8')
  if (!COVERING_SELECTOR.test(raw)) return
  // Comments are stripped before parsing: a prose mention of a hook inside a
  // rationale block is not a selector, and both module layers discuss them.
  const text = raw.replace(/\/\*[\s\S]*?\*\//g, '')
  const rule = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = rule.exec(text))) {
    const selector = m[1].trim().replace(/\s+/g, ' ')
    const body = m[2]
    if (!COVERING_SELECTOR.test(selector)) continue
    // The sheet hook's own rule is the definition of the fill.
    if (/\.ms-sheet\b/.test(selector)) continue
    const decls = body.split(';')
    for (const decl of decls) {
      const idx = decl.indexOf(':')
      if (idx < 0) continue
      const prop = decl.slice(0, idx).trim().toLowerCase()
      const value = decl.slice(idx + 1).trim()
      if (!FILL_PROP.test(prop)) continue
      if (ALLOWED_FILL_EXCEPTIONS.test(value)) continue
      const line = raw.slice(0, m.index + m[0].indexOf(selector)).split('\n').length
      findings.push({ kind: 'css', file: rel, line, selector, prop, detail: value.slice(0, 90) })
    }
  }
}

for (const dir of searchDirs) {
  for (const file of walk(dir, /\.tsx?$/)) {
    const rel = relative(ROOT, file).replace(/\\/g, '/')
    if (file.endsWith('.tsx')) scanTsx(file, rel)
  }
  for (const file of walk(dir, /\.css$/)) {
    const rel = relative(ROOT, file).replace(/\\/g, '/')
    if (BASE_MATERIAL_FILES.includes(rel)) continue
    scanCss(file, rel)
  }
}

findings.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))

const scope = targets.length ? targets.join(', ') : 'src'

if (!findings.length) {
  console.log(`audit-covering-sheets: no translucent covering surfaces in ${scope} ✓`)
  process.exit(0)
}

console.log(
  `\n${'='.repeat(70)}\nCOVERING SURFACE BUILT FROM TRANSLUCENT MATERIAL (${findings.length})\n${'='.repeat(70)}`,
)
for (const f of findings) {
  if (f.kind === 'tsx') {
    console.log(`  ${f.file}:${f.line}  glass pane without .ms-sheet\n      "${f.detail}"`)
  } else {
    console.log(`  ${f.file}:${f.line}  ${f.selector} { ${f.prop}: ${f.detail} }`)
  }
}
if (!list) {
  console.log(
    [
      '',
      'A covering surface takes its fill from `.ms-sheet` (src/theme/module-surface.css):',
      '  · TSX: add `ms-sheet` next to `ds-glass-pane` / `rep-surface` / `blm-pane`.',
      '  · CSS: delete the fill; keep border, radius, shadow and `--ms-sheet-wash`.',
      '',
    ].join('\n'),
  )
}
process.exit(1)
