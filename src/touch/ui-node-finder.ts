import type { UiNodeQuery, UiNodeMatch } from '../types/gesture.js';
import type {
  ScrollHorizonResult,
  ScrollHorizonContainer,
} from '../types/vision.js';
export interface HierarchyComplexityMetrics {
  totalNodes: number;
  maxDepth: number;
  redundantContainers: number;
  interactiveCount: number;
  inputCount: number;
  textCount: number;
}

const XML_ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&quot;': '"',
  '&apos;': "'",
  '&lt;': '<',
  '&gt;': '>',
  '&nbsp;': ' ',
  '&#10;': '\n',
  '&#13;': '\r',
};

/**
 * Decodes standard XML entities and numeric character references in a single safe pass,
 * preventing accidental double-decoding (e.g. &amp;lt; turning into <).
 */
function decodeXmlEntities(str: string): string {
  if (!str) return '';
  if (!str.includes('&')) {
    return str.includes('\u00A0') ? str.replace(/\u00A0/g, ' ') : str;
  }
  const decoded = str.replace(
    /&(?:amp|quot|apos|lt|gt|nbsp|#10|#13|#(\d+)|#x([0-9a-fA-F]+));/g,
    (match, dec, hex) => {
      if (XML_ENTITY_MAP[match] !== undefined) {
        return XML_ENTITY_MAP[match];
      }
      if (dec) {
        const num = parseInt(dec, 10);
        return Number.isFinite(num) && num >= 0 && num <= 0x10ffff ? String.fromCodePoint(num) : '';
      }
      if (hex) {
        const num = parseInt(hex, 16);
        return Number.isFinite(num) && num >= 0 && num <= 0x10ffff ? String.fromCodePoint(num) : '';
      }
      return match;
    }
  );
  return decoded.includes('\u00A0') ? decoded.replace(/\u00A0/g, ' ') : decoded;
}

/**
 * Normalizes string for fuzzy/exact matching by:
 * 1. Decoding XML entities (&amp;, &#x2026;, etc.)
 * 2. Normalizing typographical Unicode characters:
 *    - Ellipsis: '…' (U+2026) -> '...'
 *    - Smart/curly single quotes: [‘’‚‛] -> "'"
 *    - Smart/curly double quotes: [“”„‟] -> '"'
 *    - Hyphens & dashes: [‐‑‒–—―\u2212] -> '-'
 *    - Non-breaking & special spaces: [\u00A0\u2000-\u200A\u202F\u205F\u3000] -> ' '
 *    - Zero-width spaces & BOM: [\u200B\uFEFF] -> ''
 * 3. Collapsing consecutive whitespace, trimming, and lowercasing.
 */
function normalizeForMatch(str: string): string {
  if (!str) return '';
  return decodeXmlEntities(str)
    .replace(/\u2026/g, '...')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u200B\uFEFF]/g, '')
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Strips trailing ellipsis (e.g. '...' or '…') and whitespace for flexible selector matching. */
function stripTrailingEllipsis(str: string): string {
  return str.replace(/(\.{3,}|\u2026|\s*\.\.\.)+$/g, '').trim();
}

/** Android text-entry class names: nodes that accept typed input rather than contact. */
const TEXT_INPUT_CLASS_REGEX = /(EditText|AutoCompleteTextView|SearchView|TextInput|TextEdit)/i;

/** Whether a node accepts typed input, by password flag or its class name. */
function isTextInputNode(node: UiNodeMatch): boolean {
  return node.password === true || TEXT_INPUT_CLASS_REGEX.test(node.className);
}

/** Whether a node is a modern Compose/Flutter/WebView focused text-entry node. */
function isModernFocusedTextNode(node: UiNodeMatch): boolean {
  return (
    node.focused === true &&
    !/(Button|Image|CheckBox|Switch|RadioButton|SeekBar|ProgressBar|ScrollView|RecyclerView|ListView)/i.test(
      node.className
    ) &&
    /(View|TextView)$/i.test(node.className)
  );
}

/** Whether a node may hold user-entered or password field text that must be redacted from outputs. */
function isSensitiveTextNode(node: UiNodeMatch): boolean {
  return isTextInputNode(node) || isModernFocusedTextNode(node);
}

/** Returns resource-id suffix (after `:id/`) or raw resourceId, trimmed. */
function getResourceIdSuffix(resourceId?: string): string {
  if (!resourceId) return '';
  return (resourceId.split(':id/').pop() || resourceId).trim();
}

/** Returns a safe accessibility label for a node, suppressing text and content-desc on password and editable/focused input nodes. */
function getSafeNodeLabel(node: UiNodeMatch): { label: string; explicitLabel: string; resIdSuffix: string } {
  const resIdSuffix = getResourceIdSuffix(node.resourceId);
  if (node.password === true) {
    return { label: resIdSuffix || 'Password Field', explicitLabel: '', resIdSuffix };
  }
  if (isSensitiveTextNode(node)) {
    return { label: resIdSuffix || 'Text Field', explicitLabel: '', resIdSuffix };
  }
  const explicitLabel = (node.text || node.desc || '').trim();
  return { label: explicitLabel || resIdSuffix || '', explicitLabel, resIdSuffix };
}

/** Finds safe explicit text or content-description from non-sensitive child nodes nested inside a container's bounds. */
function findContainedLabel(container: UiNodeMatch, nodes: UiNodeMatch[]): string | undefined {
  const b = container.bounds;
  for (const other of nodes) {
    if (other === container) continue;
    if (isSensitiveTextNode(other)) continue;
    const ob = other.bounds;
    if (ob.left >= b.left && ob.right <= b.right && ob.top >= b.top && ob.bottom <= b.bottom) {
      const explicit = (other.text || other.desc || '').trim();
      if (explicit) return explicit;
    }
  }
  return undefined;
}

/**
 * High-performance Android uiautomator XML parser and element locator.
 * Extracts element coordinates, clickable status, and bounding boxes in-memory.
 */
export class UiNodeFinder {
  /**
   * Returns order-independent owned coordinate extents when scoped to a package.
   * Unscoped callers retain legacy root-bound inference; neither path verifies physical display size.
   */
  static parseDisplayDimensions(xml: string, packageName?: string): { width: number; height: number } | undefined {
    // Scoped extents describe the app hierarchy, not a verified physical display size.
    if (packageName) {
      let extent: { width: number; height: number } | undefined;
      for (const match of xml.matchAll(/<node\b((?:[^"'>]|"[^"]*"|'[^']*')+?)\/?>/g)) {
        if (this.parseNodeAttributes(match[1]).pkg !== packageName) continue;
        const bounds = match[1].match(/bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"/);
        if (!bounds) continue;
        const [left, top, right, bottom] = bounds.slice(1).map(Number);
        if (right <= left || bottom <= top || right <= 0 || bottom <= 0) continue;
        extent = { width: Math.max(extent?.width ?? 0, right), height: Math.max(extent?.height ?? 0, bottom) };
      }
      return extent;
    }
    const rootMatch = xml.match(/bounds="\[0,0\]\[(\d+),(\d+)\]"/);
    if (rootMatch) {
      const width = parseInt(rootMatch[1], 10);
      const height = parseInt(rootMatch[2], 10);
      if (width > 0 && height > 0) return { width, height };
    }
    // Fallback for non-zero top-left offsets (e.g. status bar insets or split-screen windows)
    const fallbackMatch = xml.match(/<hierarchy\b[^>]*>[\s\r\n]*<node\b[^>]*bounds="\[\d+,\d+\]\[(\d+),(\d+)\]"/i);
    if (fallbackMatch) {
      const width = parseInt(fallbackMatch[1], 10);
      const height = parseInt(fallbackMatch[2], 10);
      if (width > 0 && height > 0) return { width, height };
    }
    return undefined;
  }

  /**
   * Fast single-pass attribute extractor for Android uiautomator node tags.
   * Scans attributes in a single linear pass instead of executing 12 independent full-string regex searches.
   */
  private static parseNodeAttributes(attrsStr: string): ParsedNodeAttributes {
    let rawText = '';
    let rawDesc = '';
    let resourceId = '';
    let className = '';
    let pkg = '';
    let clickable = false;
    let scrollable = false;
    let enabled = true;
    let focused = false;
    let selected = false;
    let checked = false;
    let password = false;

    // Single linear pass over attribute="value" or attribute='value' pairs
    const attrRegex = /\b([a-zA-Z-]+)=(?:"([^"]*)"|'([^']*)')/g;
    let m: RegExpExecArray | null;
    while ((m = attrRegex.exec(attrsStr)) !== null) {
      const name = m[1];
      const val = m[2] !== undefined ? m[2] : m[3];
      switch (name) {
        case 'text':
          rawText = val;
          break;
        case 'content-desc':
          rawDesc = val;
          break;
        case 'resource-id':
          resourceId = val.trim();
          break;
        case 'class':
          className = val;
          break;
        case 'package':
          pkg = val.trim();
          break;
        case 'clickable':
          clickable = val === 'true';
          break;
        case 'scrollable':
          scrollable = val === 'true';
          break;
        case 'enabled':
          enabled = val !== 'false';
          break;
        case 'focused':
          focused = val === 'true';
          break;
        case 'selected':
          selected = val === 'true';
          break;
        case 'checked':
          checked = val === 'true';
          break;
        case 'password':
          password = val === 'true';
          break;
      }
    }

    return {
      text: decodeXmlEntities(rawText),
      desc: decodeXmlEntities(rawDesc),
      resourceId,
      className,
      pkg,
      clickable,
      scrollable,
      enabled,
      focused,
      selected,
      checked,
      password,
    };
  }

  /**
   * Parses Android UI hierarchy XML and extracts all valid UI nodes.
   * Handles quote-nested '>' characters and decodes XML entities safely.
   */
  static parseNodes(xml: string, packageName?: string): UiNodeMatch[] {
    const nodes: UiNodeMatch[] = [];
    if (!xml || xml.length === 0) return nodes;

    const dims = this.parseDisplayDimensions(xml, packageName);
    const maxW = dims?.width;
    const maxH = dims?.height;

    // Quote-aware regex: permits '>' inside quoted attributes (e.g. text="A > B")
    const nodeRegex = /<node\b((?:[^"'>]|"[^"]*"|'[^']*')+?)\/?>/g;
    let match: RegExpExecArray | null;

    while ((match = nodeRegex.exec(xml)) !== null) {
      const attrsStr = match[1];
      const attrs = this.parseNodeAttributes(attrsStr);
      if (packageName && attrs.pkg && attrs.pkg !== packageName) continue;

      // Match negative bounds for partially off-screen or scrolled elements (e.g. [-20, -50][1440, 120])
      const boundsMatch = attrsStr.match(/bounds=["']\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]["']/);
      if (!boundsMatch) continue;

      const left = parseInt(boundsMatch[1], 10);
      const top = parseInt(boundsMatch[2], 10);
      const right = parseInt(boundsMatch[3], 10);
      const bottom = parseInt(boundsMatch[4], 10);

      // Skip invalid or collapsed zero-size nodes, or nodes completely off-screen
      if (right <= left || bottom <= top || right <= 0 || bottom <= 0) continue;
      if (maxW !== undefined && left >= maxW) continue;
      if (maxH !== undefined && top >= maxH) continue;

      // Calculate tap center within the visible on-screen viewport
      const visibleLeft = Math.max(0, left);
      const visibleTop = Math.max(0, top);
      const visibleRight = maxW !== undefined ? Math.min(maxW, right) : right;
      const visibleBottom = maxH !== undefined ? Math.min(maxH, bottom) : bottom;

      if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) continue;

      const centerX = Math.round((visibleLeft + visibleRight) / 2);
      const centerY = Math.round((visibleTop + visibleBottom) / 2);

      nodes.push({
        bounds: { left, top, right, bottom },
        center: { x: centerX, y: centerY },
        package: attrs.pkg,
        text: attrs.text,
        desc: attrs.desc,
        resourceId: attrs.resourceId,
        className: attrs.className,
        clickable: attrs.clickable,
        scrollable: attrs.scrollable,
        focused: attrs.focused,
        enabled: attrs.enabled,
        selected: attrs.selected,
        checked: attrs.checked,
        password: attrs.password,
      });
    }

    return nodes;
  }

  /**
   * Keeps only the nodes whose window the given app owns. uiautomator stamps every node with the
   * package of the window it was dumped from, so a node that declares another app's package is a fact
   * about that other window (a soft keyboard, a system overlay, another app's dialog bled into the
   * dump) and never about the screen being read. A node that declares no package is kept: a missing
   * declaration is not evidence of another owner.
   */
  static restrictToPackage(nodes: UiNodeMatch[], packageName?: string): UiNodeMatch[] {
    if (!packageName) return nodes;
    return nodes.filter((node) => !node.package || node.package === packageName);
  }

  /**
   * Finds the best matching UI element for a given semantic query. Pass `packageName` to search only
   * the nodes that app owns; omit it to search every node on the glass, keyboard included.
   */
  static findElement(xml: string, query: UiNodeQuery, packageName?: string): UiNodeMatch | undefined {
    const nodes = this.restrictToPackage(this.parseNodes(xml), packageName);
    if (nodes.length === 0) return undefined;

    const targetText = query.text ? normalizeForMatch(query.text) : undefined;
    const targetDesc = query.desc ? normalizeForMatch(query.desc) : undefined;
    const targetResId = query.resourceId ? query.resourceId.trim().toLowerCase() : undefined;
    const targetClass = query.className ? query.className.trim().toLowerCase() : undefined;
    const targetTag = query.targetTag ? query.targetTag.trim().toLowerCase() : undefined;

    if (!targetText && !targetDesc && !targetResId && !targetClass && !targetTag) return undefined;

    const candidates = nodes.map((node) => ({
      node,
      nText: targetText !== undefined || targetTag !== undefined ? normalizeForMatch(node.text) : undefined,
      nDesc: targetDesc !== undefined || targetTag !== undefined ? normalizeForMatch(node.desc) : undefined,
      lowerClass: targetClass !== undefined ? node.className.toLowerCase() : undefined,
      lowerResId: targetResId !== undefined || targetTag !== undefined ? node.resourceId.toLowerCase() : undefined,
    }));

    // Helper to match resource-id with full or partial suffix (e.g. "search_btn" matching "com.app:id/search_btn")
    const matchesResId = (lower: string, targetId: string) => {
      if (lower === targetId) return true;
      if (lower.endsWith(`:id/${targetId}`) || lower.endsWith(`/${targetId}`)) return true;
      return false;
    };

    const scoreCandidate = (c: (typeof candidates)[0]): number => {
      let score = 0;
      let matchedCriteria = 0;

      if (targetClass !== undefined && c.lowerClass !== undefined) {
        if (!c.lowerClass.includes(targetClass)) {
          return 0;
        }
        score += 5;
        matchedCriteria++;
      }

      // Jetpack Compose testTag / targetTag matching (first-class priority)
      if (targetTag !== undefined) {
        if (c.lowerResId !== undefined && matchesResId(c.lowerResId, targetTag)) {
          score += 15;
          matchedCriteria++;
        } else if (c.nDesc !== undefined && c.nDesc === targetTag) {
          score += 12;
          matchedCriteria++;
        } else if (c.nText !== undefined && c.nText === targetTag) {
          score += 10;
          matchedCriteria++;
        } else if (c.lowerResId !== undefined && c.lowerResId.includes(targetTag)) {
          score += 5;
          matchedCriteria++;
        }
      }

      // Text matching (exact match prioritized over substring)
      if (targetText !== undefined && c.nText !== undefined) {
        const strippedTarget = stripTrailingEllipsis(targetText);
        const strippedNode = stripTrailingEllipsis(c.nText);
        if (c.nText === targetText || (strippedTarget.length > 0 && strippedNode === strippedTarget)) {
          score += 10;
          matchedCriteria++;
        } else if (c.nText.includes(targetText) || (strippedTarget.length > 0 && c.nText.includes(strippedTarget))) {
          score += 4;
          matchedCriteria++;
        }
      }

      // Content description matching
      if (targetDesc !== undefined && c.nDesc !== undefined) {
        const strippedTarget = stripTrailingEllipsis(targetDesc);
        const strippedNode = stripTrailingEllipsis(c.nDesc);
        if (c.nDesc === targetDesc || (strippedTarget.length > 0 && strippedNode === strippedTarget)) {
          score += 10;
          matchedCriteria++;
        } else if (c.nDesc.includes(targetDesc) || (strippedTarget.length > 0 && c.nDesc.includes(strippedTarget))) {
          score += 4;
          matchedCriteria++;
        }
      }

      // Resource ID matching
      if (targetResId !== undefined && c.lowerResId !== undefined) {
        if (matchesResId(c.lowerResId, targetResId)) {
          score += 10;
          matchedCriteria++;
        } else if (c.lowerResId.includes(targetResId)) {
          score += 3;
          matchedCriteria++;
        }
      }

      if (matchedCriteria === 0) return 0;

      // Multi-criteria disambiguation bonus (rewards nodes satisfying AND combinations)
      if (matchedCriteria > 1) {
        score += matchedCriteria * 10;
      }

      // Prioritize clickable interactive elements
      if (c.node.clickable) {
        score += 2;
      }

      return score;
    };

    const scored = candidates
      .map((c) => ({ node: c.node, score: scoreCandidate(c) }))
      .filter((s) => s.score > 0);

    if (scored.length === 0) return undefined;

    // Stable sort by score descending
    scored.sort((a, b) => b.score - a.score);
    return scored[0].node;
  }

  /** Resolves a tap selector conjunctively, rejecting ambiguous live matches. */
  static resolveTapTarget(
    xml: string,
    query: UiNodeQuery,
    label?: string
  ): UiNodeMatch | undefined {
    const targetLabel = label ? normalizeForMatch(label) : undefined;
    const targetTag = query.targetTag ? query.targetTag.trim().toLowerCase() : undefined;
    const targetText = query.text ? normalizeForMatch(query.text) : undefined;
    const targetDesc = query.desc ? normalizeForMatch(query.desc) : undefined;
    const targetId = query.resourceId?.trim().toLowerCase();
    const targetClass = query.className?.trim().toLowerCase();
    if (!targetLabel && !targetTag && !targetText && !targetDesc && !targetId && !targetClass) return undefined;

    const matchesId = (value: string, expected: string): boolean => {
      const lower = value.toLowerCase();
      return lower === expected || lower.endsWith(`:id/${expected}`) || lower.endsWith(`/${expected}`);
    };
    const matchesTag = (node: UiNodeMatch): boolean => {
      if (!targetTag) return true;
      const strippedTag = stripTrailingEllipsis(targetTag);
      return matchesId(node.resourceId, targetTag) ||
        normalizeForMatch(node.desc) === targetTag ||
        normalizeForMatch(node.text) === targetTag ||
        (strippedTag.length > 0 && (
          stripTrailingEllipsis(normalizeForMatch(node.desc)) === strippedTag ||
          stripTrailingEllipsis(normalizeForMatch(node.text)) === strippedTag
        )) ||
        node.resourceId.toLowerCase().includes(targetTag);
    };
    const matchesLabel = (node: UiNodeMatch, exact: boolean): boolean => {
      if (!targetLabel) return true;
      const values = [normalizeForMatch(node.text), normalizeForMatch(node.desc)];
      const strippedTarget = stripTrailingEllipsis(targetLabel);
      if (exact) {
        return values.some(value =>
          value === targetLabel ||
          (strippedTarget.length > 0 && stripTrailingEllipsis(value) === strippedTarget)
        ) || matchesId(node.resourceId, targetLabel);
      }
      return values.some(value =>
        value.includes(targetLabel) ||
        (strippedTarget.length > 0 && value.includes(strippedTarget)) ||
        (strippedTarget.length > 0 && stripTrailingEllipsis(value).includes(strippedTarget))
      ) || matchesId(node.resourceId, targetLabel);
    };
    let candidates = this.parseNodes(xml, query.packageName).filter(node =>
      (!targetTag || matchesTag(node)) &&
      (!targetText || normalizeForMatch(node.text).includes(targetText)) &&
      (!targetDesc || normalizeForMatch(node.desc).includes(targetDesc)) &&
      (!targetId || matchesId(node.resourceId, targetId)) &&
      (!targetClass || node.className.toLowerCase().includes(targetClass)) &&
      matchesLabel(node, false)
    );
    if (targetLabel) {
      const exact = candidates.filter(node => matchesLabel(node, true));
      if (exact.length > 0) candidates = exact;
    }
    if (candidates.length > 1) {
      // 1. If explicitly clickable candidates exist, prefer them over passive labels
      const clickableOnly = candidates.filter(node => node.clickable);
      if (clickableOnly.length > 0) {
        candidates = clickableOnly;
      }
    }
    if (candidates.length > 1) {
      // 2. Resolve nested containment (e.g. Compose Button enclosing a TextView with identical text)
      const leaves = candidates.filter(c1 =>
        !candidates.some(c2 => c1 !== c2 &&
          c2.bounds.left >= c1.bounds.left && c2.bounds.right <= c1.bounds.right &&
          c2.bounds.top >= c1.bounds.top && c2.bounds.bottom <= c1.bounds.bottom
        )
      );
      if (leaves.length === 1) {
        candidates = leaves;
      }
    }
    if (candidates.length > 1) {
      const details = candidates.slice(0, 5).map((node, i) => {
        const idSuffix = node.resourceId ? ` [#${node.resourceId.split('/').pop()}]` : '';
        const clsSuffix = node.className ? ` [${node.className.split('.').pop()}]` : '';
        const label = node.text || node.desc || 'unlabeled';
        return `${i + 1}) "${label}" at (${node.center.x}, ${node.center.y})${idSuffix}${clsSuffix}`;
      }).join('; ');
      throw new Error(`Ambiguous tap selector: ${candidates.length} live elements match [${details}]. Provide additional selectors (resourceId, className) or explicit coordinates.`);
    }
    return candidates[0];
  }

  /**
   * Resolves an element's canonical label with a deterministic priority
   * (visible text -> content description -> resource id), so perception and
   * element matchers always name an element identically.
   */
  static deriveCanonicalLabel(node: UiNodeMatch): string {
    return (node.text || node.desc || node.resourceId || '').trim();
  }

  /**
   * Returns a privacy-safe display label for any node: suppresses `text` (and matching
   * `content-desc` mirrors) on editable/focused input nodes and suppresses both `text` and
   * `content-desc` on `password="true"` nodes.
   */
  static getSafeDisplayLabel(node: UiNodeMatch): string {
    return getSafeNodeLabel(node).label;
  }

  /**
   * Masks non-empty `text` and `content-desc` attributes on password, editable, and modern
   * focused text-entry nodes so hierarchy snapshots and summaries cannot expose user-entered,
   * password, or distinct content-desc strings.
   *
   * When `redactValues` is provided, also masks `text` and `content-desc` attributes on any node
   * whose XML-decoded, NFC-normalized value:
   * - exactly equals a non-empty, non-whitespace-only entry, OR
   * - contains an entry whose NFC code-point length is at least 8 characters (embedded-substring
   *   redaction for unfocused TextView wrappers mirroring injected input), preserving surrounding
   *   XML-escaped prefix/suffix content.
   * Unrelated labels, headers, and buttons are preserved.
   */
  static redactInputFieldText(
    xml: string,
    replacement: string = '[REDACTED]',
    redactValues?: readonly string[]
  ): string {
    if (!xml) return xml;
    const MIN_EMBEDDED_REDACT_LENGTH = 8;
    const escapeXmlAttr = (value: string, quote: string): string => {
      const escaped = value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\r/g, '&#13;')
        .replace(/\n/g, '&#10;');
      return quote === "'" ? escaped.replace(/'/g, '&apos;') : escaped.replace(/"/g, '&quot;');
    };
    const normalizedTargets = new Set<string>();
    const substringSet = new Set<string>();
    if (redactValues) {
      for (const raw of redactValues) {
        if (typeof raw !== 'string') continue;
        const canonical = raw.replace(/\u00A0/g, ' ').normalize('NFC');
        if (canonical.trim().length === 0) continue;
        normalizedTargets.add(canonical);
        if (Array.from(canonical).length >= MIN_EMBEDDED_REDACT_LENGTH) {
          substringSet.add(canonical);
        }
      }
    }
    const substringTargets = Array.from(substringSet).sort((a, b) => b.length - a.length);
    const matchesExactTarget = (rawAttrValue: string): boolean => {
      if (normalizedTargets.size === 0 || rawAttrValue.length === 0) return false;
      const decoded = decodeXmlEntities(rawAttrValue).normalize('NFC');
      if (decoded.trim().length === 0) return false;
      return normalizedTargets.has(decoded);
    };
    const redactEmbedded = (rawAttrValue: string, quote: string): string | undefined => {
      if (substringTargets.length === 0 || rawAttrValue.length === 0) return undefined;
      const decoded = decodeXmlEntities(rawAttrValue).normalize('NFC');
      if (decoded.trim().length === 0) return undefined;
      let changed = false;
      const parts: Array<{ text: string; isRedacted: boolean }> = [{ text: decoded, isRedacted: false }];
      for (const target of substringTargets) {
        for (let i = parts.length - 1; i >= 0; i--) {
          const part = parts[i];
          if (part.isRedacted || !part.text.includes(target)) continue;
          changed = true;
          const pieces = part.text.split(target);
          const expanded: Array<{ text: string; isRedacted: boolean }> = [];
          for (let j = 0; j < pieces.length; j++) {
            if (pieces[j].length > 0) expanded.push({ text: pieces[j], isRedacted: false });
            if (j < pieces.length - 1) expanded.push({ text: replacement, isRedacted: true });
          }
          parts.splice(i, 1, ...expanded);
        }
      }
      if (!changed) return undefined;
      return parts.map((p) => (p.isRedacted ? p.text : escapeXmlAttr(p.text, quote))).join('');
    };
    const readAttr = (attrs: string, name: string): { quote: string; value: string } | undefined => {
      const m = new RegExp(`(?:^|\\s)${name}=("([^"]*)"|'([^']*)')`).exec(attrs);
      if (!m) return undefined;
      return m[2] !== undefined ? { quote: '"', value: m[2] } : { quote: "'", value: m[3] };
    };
    const isModernFocusedText = (attrs: string): boolean => {
      if (readAttr(attrs, 'focused')?.value !== 'true') return false;
      const cls = readAttr(attrs, 'class')?.value || '';
      return (
        !/(Button|Image|CheckBox|Switch|RadioButton|SeekBar|ProgressBar|ScrollView|RecyclerView|ListView)/i.test(cls) &&
        /(View|TextView)$/i.test(cls)
      );
    };

    // Quote-aware node matcher: permits '>' inside quoted attribute values (e.g. text="a > secret").
    return xml.replace(/<node\b((?:[^"'>]|"[^"]*"|'[^']*')+?)(\s*\/?>)/g, (full, attrs: string, close: string) => {
      const cls = readAttr(attrs, 'class')?.value || '';
      const isPassword = readAttr(attrs, 'password')?.value === 'true';
      const isSensitiveNode = isPassword || TEXT_INPUT_CLASS_REGEX.test(cls) || isModernFocusedText(attrs);
      const textAttr = readAttr(attrs, 'text');
      const descAttr = readAttr(attrs, 'content-desc');

      const nextTextValue =
        textAttr && textAttr.value
          ? isSensitiveNode || matchesExactTarget(textAttr.value)
            ? replacement
            : redactEmbedded(textAttr.value, textAttr.quote)
          : undefined;
      const nextDescValue =
        descAttr && descAttr.value
          ? isSensitiveNode || matchesExactTarget(descAttr.value)
            ? replacement
            : redactEmbedded(descAttr.value, descAttr.quote)
          : undefined;

      if (nextTextValue === undefined && nextDescValue === undefined) return full;

      let updated = attrs;
      if (nextTextValue !== undefined && textAttr) {
        updated = updated.replace(
          /(^|\s)text=("[^"]*"|'[^']*')/,
          (_m, prefix: string) => `${prefix}text=${textAttr.quote}${nextTextValue}${textAttr.quote}`
        );
      }
      if (nextDescValue !== undefined && descAttr) {
        updated = updated.replace(
          /(^|\s)content-desc=("[^"]*"|'[^']*')/,
          (_m, prefix: string) => `${prefix}content-desc=${descAttr.quote}${nextDescValue}${descAttr.quote}`
        );
      }
      return `<node${updated}${close}`;
    });
  }

  /**
   * Locates the text field that currently owns input focus, letting destructive actions such as
   * clearing size themselves against the live field content instead of guessing a keystroke count.
   * Supports standard Android EditTexts, password inputs, and Compose/Flutter/WebView text nodes.
   * Pass `packageName` to restrict input focus detection strictly to the target application.
   */
  static findFocusedInput(xml: string, packageName?: string): UiNodeMatch | undefined {
    const allNodes = this.parseNodes(xml);
    const isImePkg = (pkg?: string) =>
      Boolean(pkg && /inputmethod|keyboard|honeyboard|swiftkey|virtualkeyboard/i.test(pkg));

    // Keep explicit package scope; unscoped reads exclude IME nodes.
    const candidates = packageName
      ? this.restrictToPackage(allNodes, packageName)
      : allNodes.filter((node) => !isImePkg(node.package));

    // 1. High-confidence match: Explicit EditText / TextInput class or password field with input focus
    const explicit = candidates.find((node) => node.focused === true && isTextInputNode(node));
    if (explicit) return explicit;

    // 2. Modern framework match (Jetpack Compose, Flutter, WebView):
    // A focused text/view node that is not a button, image, switch, or scroll container
    const modern = candidates.find((node) => isModernFocusedTextNode(node));
    if (modern) return modern;

    return undefined;
  }

  /**
   * Summarizes visible interactive or labeled elements currently present on screen for diagnostics.
   * Isolates elements belonging to the target package when packageName is provided and always
   * redacts password and editable field text values.
   */
  static getScreenSummary(xml: string, limit: number = 8, packageName?: string): string {
    const allNodes = this.parseNodes(xml);
    const nodes = this.restrictToPackage(allNodes, packageName);
    const visible = nodes
      .filter((n) => n.text || n.desc || n.resourceId || n.password)
      .slice(0, limit)
      .map((n) => {
        const label = this.getSafeDisplayLabel(n);
        return `"${label}" (${n.clickable ? 'clickable' : 'static'} at ${n.center.x},${n.center.y})`;
      });
    return visible.length > 0 ? visible.join(', ') : 'No labeled elements found';
  }

  /**
   * Generates an actionable diagnostic hint when an element cannot be found on screen,
   * inspecting whether scrollable containers exist so AI agents know to scroll.
   */
  static getDiagnosticHint(xml: string, preParsedNodes?: UiNodeMatch[]): string {
    try {
      const horizon = this.getScrollHorizon(xml, preParsedNodes);
      if (horizon.hasScrollableContent && horizon.containers.length > 0) {
        const c = horizon.containers[0];
        const dir = c.orientation === 'horizontal' ? 'right' : 'down';
        const cls = c.className.split('.').pop() || 'ScrollView';
        return ` [Diagnostic Hint: Screen has ${horizon.totalContainers} scrollable container(s) (e.g. ${cls} at [${c.bounds.left},${c.bounds.top}][${c.bounds.right},${c.bounds.bottom}]). Target element may be located off-screen. Try scrolling ${dir} with devgen_lite_dispatch_gesture { direction: '${dir}' }.]`;
      }
    } catch {
      // Diagnostic hints must never throw
    }
    return '';
  }

  /**
   * Generates a compact, token-efficient summary of the active screen
   * isolating clickable actions, editable text inputs, visible titles/text,
   * and tracking unlabeled interactive icons.
   */
  static getCompactInspection(
    xml: string,
    packageName?: string,
    options?: { allTexts?: boolean; verbose?: boolean; allClickables?: boolean }
  ): {
    clickables: Array<{
      label: string;
      center: { x: number; y: number };
      bounds: { left: number; top: number; right: number; bottom: number };
      width: number;
      height: number;
      enabled: boolean;
      selected: boolean;
      checked: boolean;
      isSmallTarget: boolean;
      resourceIdSuffix?: string;
    }>;
    inputs: Array<{
      label: string;
      password: boolean;
      center: { x: number; y: number };
      bounds?: { left: number; top: number; right: number; bottom: number };
      resourceIdSuffix?: string;
    }>;
    texts: string[];
    unlabeledCount: number;
    scrollAreas: Array<{
      orientation: 'vertical' | 'horizontal';
      bounds: string;
      suggestedAction: string;
    }>;
    smallTargetWarnings: string[];
    truncatedTexts: string[];
    tightSpacingAlerts: string[];
    totalClickables: number;
    totalInputs: number;
    totalTexts: number;
  } {
    const allNodes = this.parseNodes(xml);
    const nodes = this.restrictToPackage(allNodes, packageName);
    const clickables: Array<{
      label: string;
      center: { x: number; y: number };
      bounds: { left: number; top: number; right: number; bottom: number };
      width: number;
      height: number;
      enabled: boolean;
      selected: boolean;
      checked: boolean;
      isSmallTarget: boolean;
      resourceIdSuffix?: string;
    }> = [];
    const inputs: Array<{
      label: string;
      password: boolean;
      center: { x: number; y: number };
      bounds?: { left: number; top: number; right: number; bottom: number };
      resourceIdSuffix?: string;
    }> = [];
    const textsSet = new Set<string>();
    const smallTargetWarnings: string[] = [];
    const truncatedTexts: string[] = [];
    let unlabeledCount = 0;

    for (const node of nodes) {
      const isInput = isTextInputNode(node);
      const isSensitive = isSensitiveTextNode(node);
      const safe = getSafeNodeLabel(node);
      const explicitLabel = safe.explicitLabel;
      const resIdSuffix = safe.resIdSuffix;
      const containedLabel = (!explicitLabel && !resIdSuffix && node.clickable && !isSensitive) ? findContainedLabel(node, nodes) : undefined;
      const label = isSensitive ? safe.label : (explicitLabel || resIdSuffix || containedLabel || '');
      const resourceIdSuffix = (resIdSuffix && resIdSuffix !== explicitLabel) ? resIdSuffix : undefined;

      // Detect text truncation / ellipsis indicator (never from editable/password/sensitive nodes)
      if (!isSensitive && node.text && (node.text.endsWith('...') || node.text.endsWith('…'))) {
        if (!truncatedTexts.includes(node.text)) {
          truncatedTexts.push(node.text);
        }
      }

      if (isInput) {
        inputs.push({
          label: safe.label,
          password: !!node.password,
          center: node.center,
          bounds: node.bounds,
          resourceIdSuffix,
        });
      } else if (node.clickable) {
        const width = node.bounds.right - node.bounds.left;
        const height = node.bounds.bottom - node.bounds.top;
        const isSmall = (width > 0 && width < 80) || (height > 0 && height < 80);

        if (label) {
          if (!clickables.some((c) => c.label === label && c.center.x === node.center.x && c.center.y === node.center.y)) {
            clickables.push({
              label,
              center: node.center,
              bounds: node.bounds,
              width,
              height,
              enabled: node.enabled ?? true,
              selected: !!node.selected,
              checked: !!node.checked,
              isSmallTarget: isSmall,
              resourceIdSuffix,
            });

            if (isSmall && node.enabled !== false) {
              smallTargetWarnings.push(`"${label}" (${width}x${height}px)`);
            }
          }
        } else {
          if (width <= 400 && height <= 400 && width >= 10 && height >= 10) {
            unlabeledCount++;
          }
        }
      } else if (!isSensitive && explicitLabel && explicitLabel.length >= 1) {
        textsSet.add(explicitLabel);
      }
    }

    // Detect tight spacing between adjacent clickables (<45px center-to-center distance)
    // Capped to candidate set and early-exits at 5 alerts to bound algorithmic complexity to O(N)
    const tightSpacingAlerts: string[] = [];
    const spacingCandidates = clickables.slice(0, 40);
    for (let i = 0; i < spacingCandidates.length && tightSpacingAlerts.length < 5; i++) {
      for (let j = i + 1; j < spacingCandidates.length && tightSpacingAlerts.length < 5; j++) {
        const c1 = spacingCandidates[i];
        const c2 = spacingCandidates[j];
        const dist = Math.hypot(c1.center.x - c2.center.x, c1.center.y - c2.center.y);
        if (dist > 0 && dist < 45) {
          tightSpacingAlerts.push(`"${c1.label}" & "${c2.label}" (${Math.round(dist)}px apart)`);
        }
      }
    }

    const horizon = this.getScrollHorizon(xml, allNodes);
    const scrollAreas = horizon.containers.map((c) => ({
      orientation: c.orientation,
      bounds: `[${c.bounds.left},${c.bounds.top}][${c.bounds.right},${c.bounds.bottom}]`,
      suggestedAction: c.suggestedAction,
    }));

    const allTexts = Array.from(textsSet);
    const isVerbose = options?.verbose === true;
    const includeAllClickables = isVerbose || options?.allClickables === true;
    const includeAllTexts = isVerbose || options?.allTexts === true;

    return {
      clickables: includeAllClickables ? clickables : clickables.slice(0, 25),
      inputs: isVerbose ? inputs : inputs.slice(0, 10),
      texts: includeAllTexts ? allTexts : allTexts.slice(0, 25),
      unlabeledCount,
      scrollAreas,
      smallTargetWarnings: isVerbose ? smallTargetWarnings : smallTargetWarnings.slice(0, 10),
      truncatedTexts: isVerbose ? truncatedTexts : truncatedTexts.slice(0, 10),
      tightSpacingAlerts: isVerbose ? tightSpacingAlerts : tightSpacingAlerts.slice(0, 5),
      totalClickables: clickables.length,
      totalInputs: inputs.length,
      totalTexts: allTexts.length,
    };
  }

  /**
   * Extracts all clickable icon nodes that lack text or accessibility content-description.
   * Filters out full-screen containers to isolate actual interactive icon glyphs.
   */
  static getUnlabeledClickableNodes(xml: string, limit: number = 10): Array<{
    center: { x: number; y: number };
    bounds: { left: number; top: number; right: number; bottom: number };
    className: string;
    resourceId?: string;
  }> {
    const nodes = this.parseNodes(xml);
    const icons: Array<{
      center: { x: number; y: number };
      bounds: { left: number; top: number; right: number; bottom: number };
      className: string;
      resourceId?: string;
    }> = [];

    for (const node of nodes) {
      const explicitLabel = (node.text || node.desc || '').trim();
      const label = explicitLabel || (node.clickable ? findContainedLabel(node, nodes) : undefined);
      if (node.clickable && !label) {
        const width = node.bounds.right - node.bounds.left;
        const height = node.bounds.bottom - node.bounds.top;
        if (width <= 400 && height <= 400 && width >= 10 && height >= 10) {
          icons.push({
            center: node.center,
            bounds: node.bounds,
            className: node.className,
            resourceId: node.resourceId || undefined,
          });
        }
      }
    }

    return icons.slice(0, limit);
  }


  /**
   * Computes structural delta between two hierarchy snapshots (before & after).
   * Identifies what appeared, what vanished, and whether interactive state changed,
   * with ZERO image tokens spent.
   */
  static computeHierarchyDelta(beforeXml: string, afterXml: string): {
    hasChanged: boolean;
    addedClickables: string[];
    removedClickables: string[];
    addedTexts: string[];
    removedTexts: string[];
    addedInputs: string[];
    removedInputs: string[];
  } {
    const before = this.getCompactInspection(beforeXml);
    const after = this.getCompactInspection(afterXml);

    const beforeClickLabels = new Set(before.clickables.map((c) => c.label));
    const afterClickLabels = new Set(after.clickables.map((c) => c.label));

    const addedClickables = after.clickables
      .filter((c) => !beforeClickLabels.has(c.label))
      .map((c) => c.label);
    const removedClickables = before.clickables
      .filter((c) => !afterClickLabels.has(c.label))
      .map((c) => c.label);

    const beforeTexts = new Set(before.texts);
    const afterTexts = new Set(after.texts);

    const addedTexts = after.texts.filter((t) => !beforeTexts.has(t));
    const removedTexts = before.texts.filter((t) => !afterTexts.has(t));

    const beforeInputs = new Set(before.inputs.map((i) => i.label));
    const afterInputs = new Set(after.inputs.map((i) => i.label));
    const addedInputs = after.inputs
      .filter((i) => !beforeInputs.has(i.label))
      .map((i) => i.label);
    const removedInputs = before.inputs
      .filter((i) => !afterInputs.has(i.label))
      .map((i) => i.label);

    const hasChanged =
      addedClickables.length > 0 ||
      removedClickables.length > 0 ||
      addedTexts.length > 0 ||
      removedTexts.length > 0 ||
      addedInputs.length > 0 ||
      removedInputs.length > 0;

    return {
      hasChanged,
      addedClickables,
      removedClickables,
      addedTexts,
      removedTexts,
      addedInputs,
      removedInputs,
    };
  }

  /**
   * Detects sudden layout displacement / UI shifts between two sequential hierarchy states.
   * Compares positions of identical interactive or labeled elements across frames.
   */
  static detectLayoutShift(
    beforeXml: string,
    afterXml: string,
    thresholdPx: number = 15
  ): {
    hasLayoutShift: boolean;
    maxShiftPx: number;
    shiftedCount: number;
    risk: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE';
    shifts: Array<{
      label: string;
      from: { x: number; y: number };
      to: { x: number; y: number };
      shiftPx: number;
      direction: 'down' | 'up' | 'left' | 'right';
    }>;
  } {
    const beforeNodes = this.parseNodes(beforeXml);
    const afterNodes = this.parseNodes(afterXml);

    const shifts: Array<{
      label: string;
      from: { x: number; y: number };
      to: { x: number; y: number };
      shiftPx: number;
      direction: 'down' | 'up' | 'left' | 'right';
    }> = [];

    // Map before nodes by unique composite identity: (resourceId/className + content) with occurrence indexing
    // to prevent key collisions across lists/RecyclerView rows sharing identical resourceIds.
    const beforeOccurrences = new Map<string, number>();
    const beforeMap = new Map<string, UiNodeMatch>();
    for (const b of beforeNodes) {
      if (!b.text && !b.desc && !b.clickable) continue;
      const content = b.text || b.desc || '';
      const base = b.resourceId
        ? (content ? `${b.resourceId}:${content}` : b.resourceId)
        : `${b.className}:${content}`;
      const occ = beforeOccurrences.get(base) ?? 0;
      beforeOccurrences.set(base, occ + 1);
      const key = `${base}#${occ}`;
      beforeMap.set(key, b);
    }

    let maxShiftPx = 0;
    const afterOccurrences = new Map<string, number>();

    for (const a of afterNodes) {
      if (!a.text && !a.desc && !a.clickable) continue;
      const content = a.text || a.desc || '';
      const base = a.resourceId
        ? (content ? `${a.resourceId}:${content}` : a.resourceId)
        : `${a.className}:${content}`;
      const occ = afterOccurrences.get(base) ?? 0;
      afterOccurrences.set(base, occ + 1);
      const key = `${base}#${occ}`;

      const beforeMatch = beforeMap.get(key);
      if (!beforeMatch) continue;

      const dx = a.center.x - beforeMatch.center.x;
      const dy = a.center.y - beforeMatch.center.y;
      const dist = Math.round(Math.hypot(dx, dy));

      if (dist >= thresholdPx) {
        maxShiftPx = Math.max(maxShiftPx, dist);

        let direction: 'down' | 'up' | 'left' | 'right' = 'down';
        if (Math.abs(dy) >= Math.abs(dx)) {
          direction = dy > 0 ? 'down' : 'up';
        } else {
          direction = dx > 0 ? 'right' : 'left';
        }

        const label = a.text || a.desc || a.resourceId || a.className;
        shifts.push({
          label,
          from: beforeMatch.center,
          to: a.center,
          shiftPx: dist,
          direction,
        });
      }
    }

    const hasLayoutShift = shifts.length > 0;
    let risk: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE' = 'NONE';
    if (maxShiftPx >= 60) {
      risk = 'HIGH';
    } else if (maxShiftPx >= 25) {
      risk = 'MEDIUM';
    } else if (maxShiftPx >= thresholdPx) {
      risk = 'LOW';
    }

    return {
      hasLayoutShift,
      maxShiftPx,
      shiftedCount: shifts.length,
      risk,
      shifts: shifts.slice(0, 10),
    };
  }

  /**
   * Discovers all scrollable containers and computes orientation, bounds, and touch guidance.
   * Enables Antigravity to perceive off-screen horizons with ZERO image tokens spent.
   */
  static getScrollHorizon(xml: string, preParsedNodes?: UiNodeMatch[]): ScrollHorizonResult {
    const nodes = preParsedNodes ?? this.parseNodes(xml);
    const scrollableNodes = nodes.filter((n) => n.scrollable);

    if (scrollableNodes.length === 0) {
      return {
        hasScrollableContent: false,
        totalContainers: 0,
        containers: [],
      };
    }

    const dims = this.parseDisplayDimensions(xml);
    const screenWidth = dims?.width ?? 1080;
    const screenHeight = dims?.height ?? 2400;

    const containers: ScrollHorizonContainer[] = scrollableNodes.map((node, idx) => {
      const width = node.bounds.right - node.bounds.left;
      const height = node.bounds.bottom - node.bounds.top;

      const visibleLeft = Math.max(0, node.bounds.left);
      const visibleTop = Math.max(0, node.bounds.top);
      const visibleRight = Math.min(screenWidth, node.bounds.right);
      const visibleBottom = Math.min(screenHeight, node.bounds.bottom);

      const visibleWidth = Math.max(0, visibleRight - visibleLeft);
      const visibleHeight = Math.max(0, visibleBottom - visibleTop);

      const isHorizontal =
        node.className.includes('Horizontal') ||
        node.className.includes('ViewPager') ||
        width > height * 1.5;

      const orientation: 'vertical' | 'horizontal' = isHorizontal ? 'horizontal' : 'vertical';

      // Count children inside this container's bounds
      const childCount = nodes.filter(
        (child) =>
          child !== node &&
          child.bounds.left >= node.bounds.left &&
          child.bounds.right <= node.bounds.right &&
          child.bounds.top >= node.bounds.top &&
          child.bounds.bottom <= node.bounds.bottom
      ).length;

      let suggestedAction: string;
      if (orientation === 'vertical') {
        const touchX = visibleWidth > 0 ? Math.round(visibleLeft + visibleWidth * 0.5) : node.center.x;
        const touchY = visibleHeight > 0
          ? Math.round(visibleTop + visibleHeight * 0.75)
          : Math.min(screenHeight - 50, Math.max(50, Math.round(node.bounds.top + height * 0.75)));
        const clampedX = Math.min(screenWidth - 20, Math.max(20, touchX));
        const clampedY = Math.min(screenHeight - 20, Math.max(20, touchY));
        suggestedAction = `Swipe UP from (${clampedX}, ${clampedY}) to scroll down`;
      } else {
        const touchX = visibleWidth > 0
          ? Math.round(visibleLeft + visibleWidth * 0.75)
          : Math.min(screenWidth - 50, Math.max(50, Math.round(node.bounds.left + width * 0.75)));
        const touchY = visibleHeight > 0 ? Math.round(visibleTop + visibleHeight * 0.5) : node.center.y;
        const clampedX = Math.min(screenWidth - 20, Math.max(20, touchX));
        const clampedY = Math.min(screenHeight - 20, Math.max(20, touchY));
        suggestedAction = `Swipe LEFT from (${clampedX}, ${clampedY}) to scroll right`;
      }

      return {
        index: idx + 1,
        className: node.className,
        resourceId: node.resourceId || undefined,
        bounds: node.bounds,
        center: node.center,
        orientation,
        childCount,
        suggestedAction,
      };
    });

    return {
      hasScrollableContent: true,
      totalContainers: containers.length,
      containers,
    };
  }

  /**
   * Builds an intermediate nested hierarchy tree from uiautomator XML.
   */
  private static buildHierarchyTree(xml: string): RawHierarchyNode | null {
    if (!xml || xml.length === 0) return null;

    const tagRegex = /<node\b((?:[^"'>]|"[^"]*"|'[^']*')+?)(\/?>)|<\/node>/g;
    const stack: RawHierarchyNode[] = [];
    let root: RawHierarchyNode | null = null;
    let match: RegExpExecArray | null;

    while ((match = tagRegex.exec(xml)) !== null) {
      const fullMatch = match[0];
      if (fullMatch === '</node>') {
        if (stack.length > 0) {
          stack.pop();
        }
        continue;
      }

      const attrsStr = match[1];
      const isSelfClosing = match[2] === '/>';

      let left = 0;
      let top = 0;
      let right = 0;
      let bottom = 0;

      const boundsMatch = attrsStr.match(/bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"/);
      if (boundsMatch) {
        left = parseInt(boundsMatch[1], 10);
        top = parseInt(boundsMatch[2], 10);
        right = Math.max(left, parseInt(boundsMatch[3], 10));
        bottom = Math.max(top, parseInt(boundsMatch[4], 10));
      }

      const attrs = this.parseNodeAttributes(attrsStr);

      const rawNode: RawHierarchyNode = {
        className: attrs.className,
        bounds: { left, top, right, bottom },
        text: attrs.text,
        desc: attrs.desc,
        resourceId: attrs.resourceId,
        clickable: attrs.clickable,
        scrollable: attrs.scrollable,
        enabled: attrs.enabled,
        focused: attrs.focused,
        selected: attrs.selected,
        checked: attrs.checked,
        password: attrs.password,
        children: [],
      };

      if (!root) {
        root = rawNode;
      }

      if (stack.length > 0) {
        stack[stack.length - 1].children.push(rawNode);
      }

      if (!isSelfClosing) {
        stack.push(rawNode);
      }
    }

    return root;
  }

  /**
   * Counts hierarchy structure: nodes, nesting depth, single-child layout wrappers and node roles.
   * Reports measured structure only; whether that structure performs well stays the caller's judgement.
   */
  static computeTreeComplexity(xml: string): HierarchyComplexityMetrics {
    const root = this.buildHierarchyTree(xml);
    if (!root) {
      return {
        totalNodes: 0,
        maxDepth: 0,
        redundantContainers: 0,
        interactiveCount: 0,
        inputCount: 0,
        textCount: 0,
      };
    }

    let totalNodes = 0;
    let maxDepth = 0;
    let redundantContainers = 0;
    let interactiveCount = 0;
    let inputCount = 0;
    let textCount = 0;

    const countMetrics = (node: RawHierarchyNode, currentDepth: number) => {
      totalNodes++;
      if (currentDepth > maxDepth) {
        maxDepth = currentDepth;
      }
      if (node.clickable) interactiveCount++;
      if (node.password || node.className.includes('EditText')) inputCount++;
      else if (node.text && node.text.trim()) textCount++;

      // Redundant containers: non-interactive layout containers with exactly 1 child and no text/desc
      const isLayout = /(Layout|ViewGroup|Box|Column|Row|FrameLayout|RelativeLayout|LinearLayout)$/i.test(node.className);
      if (
        isLayout &&
        node.children.length === 1 &&
        !node.clickable &&
        !node.scrollable &&
        !node.text &&
        !node.desc
      ) {
        redundantContainers++;
      }

      for (const child of node.children) {
        countMetrics(child, currentDepth + 1);
      }
    };
    countMetrics(root, 1);

    return {
      totalNodes,
      maxDepth,
      redundantContainers,
      interactiveCount,
      inputCount,
      textCount,
    };
  }

}

interface ParsedNodeAttributes {
  className: string;
  text: string;
  desc: string;
  resourceId: string;
  clickable: boolean;
  scrollable: boolean;
  enabled: boolean;
  focused: boolean;
  selected: boolean;
  checked: boolean;
  password: boolean;
  pkg: string;
}

interface RawHierarchyNode {
  className: string;
  bounds: { left: number; top: number; right: number; bottom: number };
  text: string;
  desc: string;
  resourceId: string;
  clickable: boolean;
  scrollable: boolean;
  enabled: boolean;
  focused: boolean;
  selected: boolean;
  checked: boolean;
  password: boolean;
  children: RawHierarchyNode[];
}


