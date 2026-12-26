// Build-time only. Resolve lexical references against the pinned source,
// without loading the DSH desktop adapter, base class or worker pool.
import ts from "typescript";

export function unique(root, predicate, name) {
  const matches = [];
  function visit(node) {
    if (predicate(node)) matches.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  if (matches.length !== 1) throw Error("Expected exactly one DSH " + name);
  return matches[0];
}

export const variable = name => node => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some(decl => decl.name.getText() === name);

export function engineSource(source) {
  const options = { allowJs: true, noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.Latest };
  const file = ts.createSourceFile("index.js", source, options.target, true);
  if (file.parseDiagnostics.length) throw Error("Invalid DSH engine source: " + file.parseDiagnostics[0].messageText);
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === file.fileName ? file : undefined;
  const checker = ts.createProgram([file.fileName], options, host).getTypeChecker();
  const globals = new Map();
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) globals.set(decl.name.getText(), statement);
    } else if (statement.name) globals.set(statement.name.getText(), statement);
  }

  function declaration(name) {
    const node = globals.get(name);
    if (!node) throw Error("Missing DSH declaration: " + name);
    return node;
  }

  function method(name) {
    const members = declaration("SpineCompactionEngine").members;
    const node = members.find(member => ts.isMethodDeclaration(member) && member.name.getText() === name);
    if (!node?.body) throw Error("Missing DSH engine method: " + name);
    return node;
  }

  // Follow references by declaration identity. Same-named local variables,
  // object keys and comments cannot accidentally pull in unrelated services.
  function dependencies(roots, supplied) {
    const required = new Set();
    function include(node) {
      if (required.has(node)) return;
      required.add(node);
      if (!ts.isImportSpecifier(node)) ts.forEachChild(node, visit);
    }
    function visit(node) {
      if (ts.isIdentifier(node)) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
        for (const decl of symbol?.declarations ?? []) {
          if (ts.isImportSpecifier(decl) && !supplied.has(decl.name.text)) include(decl);
          if (ts.isBindingElement(decl) && ts.isVariableDeclaration(decl.parent.parent) &&
              decl.parent.parent.initializer && ts.isAwaitExpression(decl.parent.parent.initializer) &&
              !supplied.has(node.text)) {
            throw Error("Unbound DSH desktop service: " + node.text);
          }
          const statement = globals.get(node.text);
          if (statement && !supplied.has(node.text) &&
              (decl === statement || decl.parent?.parent === statement)) include(statement);
        }
      }
      ts.forEachChild(node, visit);
    }
    for (const node of roots) include(node);
    const statements = [];
    for (const node of file.statements) {
      if (ts.isImportDeclaration(node)) {
        const specifiers = node.importClause?.namedBindings?.elements?.filter(item => required.has(item));
        if (specifiers?.length) {
          const names = specifiers.map(specifier => specifier.getText()).join(", ");
          statements.push("import { " + names + " } from " + node.moduleSpecifier.getText() + ";");
        }
      } else if (required.has(node) && !supplied.has(node.name?.text)) statements.push(node.getText());
    }
    return statements.join("\n");
  }
  return { declaration, method, dependencies, file };
}

// The HTTP path uses the original async methods. The existing synchronous
// entry only admits operations whose AGY implementation is synchronous.
const synchronousCalls = new Set([
  "this.runDriverMaintenance", "this.flushPendingCaptures", "this.catalogPromise",
  "this.commitSelectedSpan", "this.ctx.sessions?.flush", "catchup.promise", "runMaintenance",
]);

export function synchronousMethod(method) {
  const result = ts.transform(method, [context => {
    function visit(node) {
      if (ts.isAwaitExpression(node)) {
        const value = node.expression;
        const target = (ts.isCallExpression(value) ? value.expression : value).getText();
        if (!synchronousCalls.has(target)) throw Error("Unbound asynchronous DSH operation: " + target);
        return ts.visitNode(value, visit);
      }
      if (node.kind === ts.SyntaxKind.AsyncKeyword) {
        if (node.parent === method || (ts.isArrowFunction(node.parent) &&
            ts.isCallExpression(node.parent.parent) && node.parent.parent.expression.getText() === "runMaintenance")) return;
        throw Error("Unbound asynchronous DSH callback in " + method.name.getText());
      }
      return ts.visitEachChild(node, visit, context);
    }
    return visit;
  }]);
  try {
    return ts.createPrinter().printNode(ts.EmitHint.Unspecified, result.transformed[0], method.getSourceFile());
  } finally {
    result.dispose();
  }
}
