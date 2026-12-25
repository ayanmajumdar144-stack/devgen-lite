import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SRC_DIR = path.resolve('src');
const SERVER_FILE = path.join(SRC_DIR, 'mcp', 'server.ts');

let failures = [];

function descendants(node, predicate) {
  const matches = [];
  function visit(current) {
    if (predicate(current)) matches.push(current);
    ts.forEachChild(current, visit);
  }
  visit(node);
  return matches;
}

function parseFile(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error(`Invalid TypeScript syntax in ${file}`);
  return source;
}

function property(object, name) {
  const matches = object.properties.filter(node =>
    ts.isPropertyAssignment(node) && node.name &&
    (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === name);
  if (matches.length !== 1) throw new Error(`Expected one literal property: ${name}`);
  return matches[0].initializer;
}

function literal(node, label) {
  if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) {
    throw new Error(`${label} must be a literal string`);
  }
  if (!node.text.trim()) throw new Error(`${label} must not be empty`);
  return node.text;
}

function readTools() {
  const source = parseFile(SERVER_FILE);
  const handlers = descendants(source, node => ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'setRequestHandler' &&
    node.arguments[0] && ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === 'ListToolsRequestSchema');
  if (handlers.length !== 1) throw new Error('Expected exactly one ListToolsRequestSchema handler');
  const callback = handlers[0].arguments[1];
  if (!callback || !ts.isArrowFunction(callback) || !ts.isBlock(callback.body)) {
    throw new Error('Expected a block-bodied ListToolsRequestSchema callback');
  }
  const returns = callback.body.statements.filter(ts.isReturnStatement);
  if (returns.length !== 1 || !returns[0].expression || !ts.isObjectLiteralExpression(returns[0].expression)) {
    throw new Error('Expected one direct literal tools return');
  }
  const tools = property(returns[0].expression, 'tools');
  if (!ts.isArrayLiteralExpression(tools)) throw new Error('Expected a literal tools array');
  return tools.elements.map(node => {
    if (!ts.isObjectLiteralExpression(node)) throw new Error('Expected literal tool registrations');
    return node;
  });
}

function check(desc, fn) {
  try {
    fn();
    console.log(`  ✅ ${desc}`);
  } catch (err) {
    console.error(`  ❌ ${desc}: ${err.message}`);
    failures.push({ desc, error: err.message });
  }
}

console.log('🛡️ DevGen Lite Architecture Gate Verification:');

// 1. Prohibited Directories & Modules Check
check('No prohibited architectural modules (report/audit/gui/dashboard)', () => {
  const prohibited = ['report', 'audit', 'gui', 'dashboard', 'export'];
  for (const dir of prohibited) {
    const fullPath = path.join(SRC_DIR, dir);
    if (fs.existsSync(fullPath)) {
      throw new Error(`Prohibited directory found: src/${dir}. DevGen Lite must not implement reporting, heuristic bug hunting, or GUI bloat.`);
    }
  }
});

// 2. Prohibited Legacy / Interlock Tools Check
check('No prohibited or removed tools/interlocks in server.ts', () => {
  if (!fs.existsSync(SERVER_FILE)) {
    throw new Error('src/mcp/server.ts not found');
  }
  const forbiddenTools = [
    'devgen_close_session', 'link-sense', 'devgen_hunt_bugs', 'devgen_export_report',
    'devgen_predict_action_impact', 'devgen_execute_intent', 'devgen_execute_capability',
    'devgen_extract_app_state_machine', 'devgen_audit_visual_integrity',
  ];
  for (const registration of readTools()) {
    const tool = literal(property(registration, 'name'), 'Tool name');
    if (forbiddenTools.includes(tool)) {
      throw new Error(`Prohibited tool registered: "${tool}". Violates the Doctrine of Pure Complementarity.`);
    }
  }
});

// 3. Strict DRY: Unified Device Serial Resolution
check('Unified device serial resolution (Strict DRY)', () => {
  const touchEnginePath = path.join(SRC_DIR, 'touch', 'touch-engine.ts');
  const source = parseFile(touchEnginePath);
  const classes = descendants(source, node => ts.isClassDeclaration(node) && node.name?.text === 'TouchEngine');
  if (classes.length !== 1) throw new Error('Expected one TouchEngine class');
  const methods = classes[0].members.filter(node => ts.isMethodDeclaration(node) && node.name.getText(source) === 'ensureSerial');
  const statement = methods[0]?.body?.statements;
  if (methods.length !== 1 || statement?.length !== 1 || !ts.isReturnStatement(statement[0]) ||
      !statement[0].expression || !ts.isCallExpression(statement[0].expression) ||
      statement[0].expression.expression.getText(source) !== 'this.bridge.resolveActiveSerial') {
    throw new Error('TouchEngine.ensureSerial must directly return this.bridge.resolveActiveSerial(...)');
  }
  const calls = descendants(classes[0], ts.isCallExpression);
  if (!calls.some(node => node.expression.getText(source) === 'this.ensureSerial')) {
    throw new Error('TouchEngine must call its ensureSerial delegate');
  }
  if (calls.filter(node => node.expression.getText(source) === 'this.bridge.resolveActiveSerial').length !== 1) {
    throw new Error('TouchEngine must not bypass its ensureSerial delegate');
  }
});

// 4. Sensory Schema Integrity Check
check('Sensory perception tools maintain self-guiding contracts in server.ts', () => {
  const tools = readTools();
  const requiredKeywords = [
    { tool: 'devgen_lite_capture_screen', kw: 'devgen_lite_inspect_screen' },
    { tool: 'devgen_lite_capture_screen', kw: 'devgen_lite_capture_motion_reel' },
    { tool: 'devgen_lite_capture_motion_reel', kw: 'temporal motion reel' },
  ];
  for (const { tool, kw } of requiredKeywords) {
    const registration = tools.find(node => literal(property(node, 'name'), 'Tool name') === tool);
    if (!registration || !literal(property(registration, 'description'), `${tool} description`).includes(kw)) {
      throw new Error(`Tool "${tool}" schema description is missing mandatory guidance keyword: "${kw}".`);
    }
  }
});

// 5. Total Tool Registration Integrity Check
check('All registered tools have name, description, and inputSchema', () => {
  const tools = readTools();
  const toolNameMatches = tools.map(node => {
    const name = literal(property(node, 'name'), 'Tool name');
    if (!/^devgen_lite_[a-z0-9_]+$/.test(name)) throw new Error(`Invalid tool name: ${name}`);
    literal(property(node, 'description'), `${name} description`);
    const schema = property(node, 'inputSchema');
    if (!ts.isObjectLiteralExpression(schema) || literal(property(schema, 'type'), `${name} schema type`) !== 'object') {
      throw new Error(`${name} inputSchema must be an object schema`);
    }
    return name;
  });
  const uniqueTools = new Set(toolNameMatches);
  const EXPECTED_TOOL_COUNT = 7;
  if (uniqueTools.size !== EXPECTED_TOOL_COUNT || toolNameMatches.length !== EXPECTED_TOOL_COUNT) {
    throw new Error(`Expected exactly ${EXPECTED_TOOL_COUNT} DevGen Lite tools registered, found ${toolNameMatches.length} registrations and ${uniqueTools.size} unique names. Update the "Runtime structure" heading in ARCHITECTURE.md, REGISTERED_TOOL_NAMES in server.ts, and this constant together when the tool surface changes.`);
  }
});

// 6. Zero Markdown Bloat: PROGRESS.md Dashboard Enforcement
check('Zero Markdown Bloat: PROGRESS.md must remain an ultra-lean active dashboard (< 4 KB, < 50 lines)', () => {
  const progressFile = path.resolve('PROGRESS.md');
  if (fs.existsSync(progressFile)) {
    const stat = fs.statSync(progressFile);
    const content = fs.readFileSync(progressFile, 'utf8');
    const lines = content.split('\n').length;
    const MAX_SIZE_BYTES = 4096;
    const MAX_LINES = 50;
    if (stat.size > MAX_SIZE_BYTES || lines > MAX_LINES) {
      throw new Error(`Zero Markdown Bloat violation: PROGRESS.md is ${stat.size} bytes and ${lines} lines (limits: ${MAX_SIZE_BYTES} bytes, ${MAX_LINES} lines). Historical step logs must strictly be archived to docs/PHASE_HISTORY.md.`);
    }
  }
});

// 7. Pure Stateless Hardware Bridge Invariant Check
check('Stateless Bridge: AGENTS.md must define pure stateless hardware execution without obsolete modes', () => {
  const agentsFile = path.resolve('AGENTS.md');
  if (fs.existsSync(agentsFile)) {
    const content = fs.readFileSync(agentsFile, 'utf8');
    if (!content.includes('Stateless Hardware Bridge') && !content.includes('Pure Stateless Hardware Bridge')) {
      throw new Error('AGENTS.md is missing mandatory stateless hardware bridge contract');
    }
    const obsoleteModes = ['app_learning', 'live_audit', 'ui_cloning'];
    for (const mode of obsoleteModes) {
      if (content.includes(`\`${mode}\``)) {
        throw new Error(`AGENTS.md still references obsolete operational mode: "${mode}"`);
      }
    }
  }
});

// 8. Declared Dispatch Surface Consistency Check
check('Declared tool surface matches the catalogue and every handler dispatch label', () => {
  const serverText = fs.readFileSync(SERVER_FILE, 'utf8');
  const declaredList = (name) => {
    const match = serverText.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\] as const;`));
    if (!match) throw new Error(`Expected a literal ${name} array in server.ts`);
    return [...match[1].matchAll(/'([a-z0-9_]+)'/g)].map(entry => entry[1]);
  };
  const registered = declaredList('REGISTERED_TOOL_NAMES');
  const internal = declaredList('INTERNAL_DISPATCH_TARGETS');
  const catalogue = readTools().map(node => literal(property(node, 'name'), 'Tool name'));
  if (registered.length !== catalogue.length || registered.some(name => !catalogue.includes(name))) {
    throw new Error(`REGISTERED_TOOL_NAMES must match the tools/list catalogue exactly (catalogue: ${catalogue.join(', ')})`);
  }
  const admitted = new Set([...registered, ...internal]);
  const handlersDir = path.join(SRC_DIR, 'mcp', 'handlers');
  if (!fs.existsSync(handlersDir)) return;
  for (const file of fs.readdirSync(handlersDir).filter(entry => entry.endsWith('.ts'))) {
    const source = parseFile(path.join(handlersDir, file));
    for (const label of descendants(source, ts.isCaseClause)) {
      if (!ts.isStringLiteral(label.expression)) continue;
      const requested = label.expression.text;
      const canonical = admitted.has(requested)
        ? requested
        : requested.startsWith('devgen_') ? `devgen_lite_${requested.slice('devgen_'.length)}` : undefined;
      if (!canonical || !admitted.has(canonical)) {
        throw new Error(`${file}: dispatch label "${requested}" is outside the declared tool surface`);
      }
    }
  }
});

// 9. Documented Tool-Count Claim Check
check('Maintained documents claim only the registered tool count', () => {
  const registeredCount = readTools().length;
  const claimPattern = new RegExp('([0-9]+)[ -]+(?:atomic[ ])?(?:MCP[ ])?tools?', 'g');
  for (const relative of ['README.md', 'PROGRESS.md', 'ARCHITECTURE.md', 'instructions.md', 'package.json']) {
    const file = path.resolve(relative);
    if (!fs.existsSync(file)) continue;
    for (const match of fs.readFileSync(file, 'utf8').matchAll(claimPattern)) {
      if (Number(match[1]) !== registeredCount) {
        throw new Error(`${relative} claims ${match[1]} tools; the registered catalogue has ${registeredCount}`);
      }
    }
  }
});

// 10. Handler Argument Schema Parity Check
check('Every handler argument read is declared in the corresponding tool inputSchema', () => {
  const tools = readTools();
  const toolSchemas = new Map();
  for (const t of tools) {
    const name = literal(property(t, 'name'), 'Tool name');
    const schema = property(t, 'inputSchema');
    const props = property(schema, 'properties');
    const propNames = new Set(props.properties.map(p =>
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : ''));
    toolSchemas.set(name, propNames);
  }

  const serverText = fs.readFileSync(SERVER_FILE, 'utf8');
  const match = serverText.match(/const INTERNAL_DISPATCH_TARGETS = \[([\s\S]*?)\] as const;/);
  if (!match) throw new Error('Expected INTERNAL_DISPATCH_TARGETS in server.ts');
  const internalTargets = new Set([...match[1].matchAll(/'([a-z0-9_]+)'/g)].map(e => e[1]));

  function resolveTool(label) {
    const canonical = label.startsWith('devgen_lite_')
      ? label
      : label.startsWith('devgen_') ? `devgen_lite_${label.slice('devgen_'.length)}` : label;
    if (internalTargets.has(canonical)) return 'devgen_lite_dispatch_gesture';
    return canonical;
  }

  const handlersDir = path.join(SRC_DIR, 'mcp', 'handlers');
  if (!fs.existsSync(handlersDir)) return;
  for (const file of fs.readdirSync(handlersDir).filter(entry => entry.endsWith('.ts'))) {
    const source = parseFile(path.join(handlersDir, file));
    const switches = descendants(source, ts.isSwitchStatement);
    for (const sw of switches) {
      let pendingLabels = [];
      for (const clause of sw.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
          pendingLabels.push(clause.expression.text);
        }
        if (clause.statements && clause.statements.length > 0) {
          const toolsForBlock = [...new Set(pendingLabels.map(resolveTool))];
          const argsAccessed = new Set();
          function checkArgsUsage(n) {
            if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'args') {
              throw new Error(`${file}: computed element access on "args" is prohibited; use static property access instead`);
            }
            if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.initializer) && n.initializer.text === 'args' && ts.isObjectBindingPattern(n.name)) {
              throw new Error(`${file}: destructuring "args" is prohibited; use static property access instead`);
            }
            if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'args' && ts.isIdentifier(n.name)) {
              argsAccessed.add(n.name.text);
            }
            ts.forEachChild(n, checkArgsUsage);
          }
          for (const s of clause.statements) {
            checkArgsUsage(s);
          }
          for (const targetTool of toolsForBlock) {
            const declared = toolSchemas.get(targetTool);
            if (!declared) continue;
            for (const prop of argsAccessed) {
              if (!declared.has(prop)) {
                throw new Error(`${file}: handler read undeclared argument "${prop}" for tool "${targetTool}"`);
              }
            }
          }
          pendingLabels = [];
        }
      }
    }
  }
});

// 11. Chaining Invariant Lock: documented chaining rules must not silently rot
check('Chaining invariants are documented in the skill and runtime guidance', () => {
  const readIfPresent = (relative) => {
    const file = path.resolve(relative);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  // Fixture roots copy only the sources they exercise, so each invariant is enforced where its
  // document exists; this is the same existsSync guard check 7 uses for AGENTS.md.
  const skill = readIfPresent('.agents/skills/devgen-app-learning/SKILL.md');
  if (skill) {
    for (const invariant of ['Next Screen Elements', 'Coordinate-First Chaining', 'Evidence Ledger and Self-Check', 'settleEvidence', 'Call Budget', 'agent round-trip', 'no duplicate read', 'Input-First Form Entry']) {
      if (!skill.includes(invariant)) throw new Error(`SKILL.md lost chaining invariant: ${invariant}`);
    }
    if (skill.includes('Read registered schemas before use')) {
      throw new Error('SKILL.md reintroduced the schema-read instruction that contradicts the zero-schema-read invariant');
    }
  }
  const runtime = readIfPresent('src/types/operational-contract.ts');
  if (runtime) {
    for (const invariant of ['Gesture Contact Semantics', 'Chaining and Telemetry', 'Terminal Read Economy']) {
      if (!runtime.includes(invariant)) throw new Error(`Runtime guidance lost: ${invariant}`);
    }
  }
  const serverText = readIfPresent('src/mcp/server.ts');
  if (serverText) {
    for (const phrase of [
      'not an input for "text"', 'excludes the post-contact settle watch', 'ignores this value',
      'bounds when each new hierarchy dump may start'
    ]) {
      if (!serverText.includes(phrase)) throw new Error(`touch parameter description lost its clause: ${phrase}`);
    }
    if (serverText.includes('2.5s hierarchy dump') || !serverText.includes('skip the delivery-verification dump')) {
      throw new Error('verifyDelivery description must state the skip without an unverified dump duration');
    }
  }
  const handlerContext = readIfPresent('src/mcp/handlers/handler-context.ts');
  if (handlerContext && !handlerContext.includes('stability not proven')) {
    throw new Error('settle note lost its fast-path stability caveat');
  }
  const inspectionEvidence = readIfPresent('src/mcp/handlers/inspection-evidence.ts');
  if (inspectionEvidence) {
    for (const phrase of ['settleEvidence: {', 'settleEvidence: context.settleEvidence']) {
      if (!inspectionEvidence.includes(phrase)) {
        throw new Error(`inspection evidence lost its settle evidence wiring: ${phrase}`);
      }
    }
  }
  const instructions = readIfPresent('instructions.md');
  if (instructions) {
    for (const phrase of ['force-stops the package', 'combined drift and crash health probe']) {
      if (!instructions.includes(phrase)) throw new Error(`instructions.md lost guidance: ${phrase}`);
    }
  }
});

// 12. Quick Matrix Schema Parity: SKILL.md tool contract must match registered inputSchema
check('SKILL.md Quick Matrix parameter contract matches registered inputSchema properties', () => {
  const readIfPresent = (relative) => {
    const file = path.resolve(relative);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const skill = readIfPresent('.agents/skills/devgen-app-learning/SKILL.md');
  if (!skill) return;

  const tools = readTools();
  const toolSchemas = new Map();
  for (const t of tools) {
    const name = literal(property(t, 'name'), 'Tool name');
    const schema = property(t, 'inputSchema');
    const props = property(schema, 'properties');
    const propNames = new Set(props.properties.map(p =>
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : ''));
    toolSchemas.set(name, propNames);
  }

  const matrixMatch = skill.match(/## Atomic Tool Quick Matrix[^\n]*\n\n([\s\S]*?)(?=\n##|$)/);
  if (!matrixMatch) {
    throw new Error('SKILL.md is missing the "## Atomic Tool Quick Matrix" section');
  }

  const lines = matrixMatch[1].split('\n').filter(line => line.trim().startsWith('- `'));
  if (lines.length !== toolSchemas.size) {
    throw new Error(`SKILL.md Quick Matrix must document all ${toolSchemas.size} registered tools (found ${lines.length})`);
  }

  for (const line of lines) {
    const match = line.match(/^-\s*`([a-z0-9_]+)`:\s*`\{([\s\S]*?)\}`/);
    if (!match) {
      throw new Error(`SKILL.md Quick Matrix has malformed tool entry: "${line}"`);
    }
    const [, toolName, rawParams] = match;
    const declaredProps = toolSchemas.get(toolName);
    if (!declaredProps) {
      throw new Error(`SKILL.md Quick Matrix documents unregistered tool: "${toolName}"`);
    }

    // Strip nested object definitions so inner properties (like crop.x) don't get matched as top-level params
    const strippedParams = rawParams.replace(/\{[^{}]*\}/g, 'object');
    const paramNames = [...strippedParams.matchAll(/([a-zA-Z0-9_]+)\?:/g)].map(m => m[1]);

    for (const param of paramNames) {
      if (!declaredProps.has(param)) {
        throw new Error(`SKILL.md Quick Matrix documents undeclared parameter "${param}" for tool "${toolName}"`);
      }
    }
  }
});

if (failures.length > 0) {
  console.error(`\n🚨 Architecture Gate Failed with ${failures.length} violation(s)!`);
  process.exit(1);
} else {
  console.log('\n✨ All Architectural Invariants Verified Clean. Gate Passed.\n');
  process.exit(0);
}

