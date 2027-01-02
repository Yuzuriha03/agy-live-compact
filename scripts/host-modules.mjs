// Bind private DSH helpers by syntax and scope. Changes to whitespace,
// adjacent declarations or comments must not alter the selected code.
import ts from "typescript";
import { unique, variable } from "./engine.mjs";

function functionBody(root, name) {
  const declaration = unique(root, node => ts.isFunctionDeclaration(node) && node.name?.text === name, name);
  return declaration.body;
}

// The number input is the only DSH UI primitive used by the validators.
// AGY supplies the raw numeric value. DSH determines the allowed range.
function settingsNumberField() {
  return {
    parse(text) {
      const raw = text.trim();
      return raw ? { kind: "set", value: Number(raw) } : { kind: "clear" };
    },
  };
}

function parseSetting(name, raw) {
  if (name === ROUTES || Object.hasOwn(BOOLEAN_DEFAULTS, name) || Object.hasOwn(OPTIONS, name)) {
    return parseSelection(name, raw);
  }
  return numberField(name).parse(raw);
}

function clientSettings(file) {
  const factory = unique(file, node => ts.isMethodDeclaration(node) && node.name.getText() === "factory", "client factory");
  const body = factory.body;
  const constants = ["ROUTES", "SUMMARY_IDS", "GROUPS", "BOOLEAN_DEFAULTS", "SELECT_DEFAULTS", "OPTIONS", "NUMBER_MIN"];
  const functions = ["presetIds", "readRoutes", "checkRoutes", "parseSelection", "numberField"];
  const bindings = [
    ...constants.map(name => unique(body, variable(name), name).getText()),
    ...functions.map(name => functionBody(body, name).parent.getText()),
    settingsNumberField.toString(),
    parseSetting.toString(),
  ].join("\n");
  // Embed the original names as a closed scope in the panel. A bundler
  // can rename module bindings, so serializing one bundled function loses
  // its references to the other validators.
  const readings = ["firstStepRate", "reading"].map(name => functionBody(body, name).parent.getText()).join("\n");
  const script = "const { checkRoutes, parseSetting, reading } = (() => {\n" + bindings + "\n" + readings +
    "\nreturn { checkRoutes, parseSetting, reading };\n})();";
  return bindings + "\nexport { GROUPS, SUMMARY_IDS, OPTIONS, BOOLEAN_DEFAULTS, SELECT_DEFAULTS, NUMBER_MIN, readRoutes, checkRoutes, parseSetting };" +
    "\nexport const settingScript = " + JSON.stringify(script) + ";";
}

function commandParser(file) {
  const controls = functionBody(file, "controlsFor");
  const handler = unique(controls, node => ts.isMethodDeclaration(node) && node.name.getText() === "handler", "command handler");
  const [args, validation, dispatch] = handler.body.statements;
  if (!ts.isVariableStatement(args) || !ts.isIfStatement(validation) || !ts.isTryStatement(dispatch)) {
    throw Error("Unexpected DSH command validation");
  }
  return file.text + "\nexport { hint as controlHint };\n" +
    "export function parseControlCommand(rawInput) {\n" + args.getText() + "\n" +
    validation.getText() + "\nreturn { action, preset };\n}";
}

function sessionControls(file) {
  // The synchronous public API receives settled totals. Asynchronous
  // commands and the panel run the whole controlStatus method.
  const body = functionBody(file, "controlStatus");
  const snapshot = unique(body, variable("savedByLayer"), "status counters");
  const statements = body.statements.slice(body.statements.indexOf(snapshot));
  if (snapshot.parent !== body || !ts.isReturnStatement(statements.at(-1))) {
    throw Error("Unexpected DSH control status");
  }
  const state = unique(body, variable("state"), "session state");
  return file.text + "\nexport { applyControls };\n" +
    "export function controlSnapshot(engine, agent, controller, { dock, sessionTotals }) {\n" +
    [state, unique(body, variable("session"), "status session"), ...statements].map(node => node.getText()).join("\n") + "\n}";
}

function observeIngress(file) {
  const body = functionBody(file, "prepareOffload");
  const candidate = unique(body, variable("candidate"), "pressure candidate");
  if (candidate.parent !== body) throw Error("Unexpected DSH ingress scope");
  // Observe the actual decision once. A Hook without a priced request
  // needs the same PTC classification for a later Bridge handoff.
  const observer = [
    "  engine.observeIngress?.(threshold, read,",
    '    name === "run_code" && (request ? Boolean(candidate) : pressureCandidate(exec, result, text, dispatches)), large);',
  ].join("\n");
  return file.text.slice(0, candidate.end) + "\n" + observer + file.text.slice(candidate.end);
}

export function hostModule(name, source) {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  if (file.parseDiagnostics.length) throw Error("Invalid upstream source: " + name);
  switch (name) {
    case "client.js": return clientSettings(file);
    case "settings.js": return source + "\nexport { bool };\n";
    case "penro-host.js": return commandParser(file);
    case "penro-controls.js": return sessionControls(file);
    case "penro-ingress.js": return observeIngress(file);
    case "penro-ingress-kind.js": return source + "\nexport { weakToken, ingressHint };\n";
    case "penro-route.js": return source + "\nexport { adapter, boundApis, reasoningModel };\n";
    case "penro-fold.js": return source + "\nexport { groupsOf, rangeTitle, activeUserSeq, content, cue };\n" +
      "export function hasBridgeRoute(session, route) { return bridgeRoutes.get(session)?.has(route) ?? false; }\n";
    case "penro-vault.js": return source + "\nexport { officialIndexTarget };\n";
    default: throw Error("Unknown upstream binding: " + name);
  }
}
