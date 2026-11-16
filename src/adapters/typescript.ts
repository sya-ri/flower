import ts from "typescript";
import { dirname, relative, resolve } from "node:path";
import { edgeId, nodeId, type GraphEdge, type GraphNode, type NodeKind } from "../model.ts";
import { portable } from "../workspace.ts";
import { emptyFragment, type AnalysisContext, type AnalysisFragment, type LanguageAdapter, type SourceFile } from "./types.ts";

/** Framework rules receive compiler symbols but return only portable evidence. */
export interface TypeScriptContext {
  workspace: AnalysisContext;
  files: ts.SourceFile[];
  fragment: AnalysisFragment;
  source(node: ts.Node): SourceFile;
  location(node: ts.Node): { file: string; line: number; endLine: number };
  declaration(node: ts.Node): ts.Declaration | undefined;
  target(node: ts.Node): GraphNode | undefined;
  owner(node: ts.Node): GraphNode;
  value(node: ts.Node | undefined, seen?: Set<ts.Node>): string | undefined;
  imported(node: ts.Node): { module: string; name: string } | undefined;
  addNode(kind: NodeKind, label: string, node: ts.Node, overrides?: Partial<GraphNode>): GraphNode;
  addEdge(from: GraphNode, to: GraphNode, node: ts.Node, kind: string, confidence: GraphEdge["confidence"], evidence: string): void;
}

/** A language adapter can host independently replaceable framework extraction rules. */
export interface TypeScriptRule { id: string; prepare?(): void; call?(node: ts.CallExpression): boolean | void }

/** Factories isolate mutable rule state between analysis runs. */
export type TypeScriptRuleFactory = (context: TypeScriptContext) => TypeScriptRule;

/** Walk syntax without relying on regular expressions or executing project code. */
export function walk(node: ts.Node, visit: (node: ts.Node) => void): void { visit(node); ts.forEachChild(node, child => walk(child, visit)); }

/** Only functions with implementations become graph symbols. */
function implemented(node: ts.Node): node is ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration | ts.ConstructorDeclaration {
  return (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) || ts.isConstructorDeclaration(node)) && Boolean(node.body);
}

/** Syntax metrics exclude nested function bodies owned by other symbols. */
function metrics(node: ts.Node, file: ts.SourceFile) {
  let branches = 0;
  let dataTransforms = 0;
  const visit = (child: ts.Node) => {
    if (child !== node && implemented(child)) return;
    if (ts.isIfStatement(child) || ts.isConditionalExpression(child) || ts.isCaseClause(child) || ts.isCatchClause(child) || ts.isForStatement(child) || ts.isForOfStatement(child) || ts.isForInStatement(child) || ts.isWhileStatement(child) || ts.isDoStatement(child)) branches++;
    if (ts.isBinaryExpression(child) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(child.operatorToken.kind)) branches++;
    if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression) && ["map", "filter", "reduce", "sort", "flatMap", "groupBy"].includes(child.expression.name.text)) dataTransforms++;
    ts.forEachChild(child, visit);
  };
  visit(node);
  return { lines: file.getLineAndCharacterOfPosition(node.end).line - file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, branches, dataTransforms };
}

/** Build programs in their own tsconfig scopes; cross-file identity uses source positions. */
export function createTypeScriptAdapter(ruleFactories: TypeScriptRuleFactory[] = []): LanguageAdapter {
  return {
    id: "typescript",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    async analyze(workspace) {
      const fragment = emptyFragment();
      const sourceByPath = new Map(workspace.files.map(file => [resolve(file.absolute), file]));
      const scopes = new Map<string, SourceFile[]>();
      for (const file of workspace.files) {
        const config = ts.findConfigFile(dirname(file.absolute), ts.sys.fileExists) ?? "";
        const list = scopes.get(config) ?? [];
        list.push(file);
        scopes.set(config, list);
      }
      const parsed = new Map<string, ts.SourceFile>();
      const checkers = new Map<ts.SourceFile, ts.TypeChecker>();
      for (const [configPath, inputs] of scopes) {
        let options: ts.CompilerOptions = { target: ts.ScriptTarget.Latest, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, allowJs: true, jsx: ts.JsxEmit.Preserve, noEmit: true, skipLibCheck: true };
        if (configPath) {
          const config = ts.readConfigFile(configPath, ts.sys.readFile);
          if (config.error) fragment.diagnostics.push({ code: "TSCONFIG", message: ts.flattenDiagnosticMessageText(config.error.messageText, " "), file: portable(relative(workspace.root, configPath)) });
          else {
            const result = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
            options = { ...result.options, allowJs: true, noEmit: true };
            for (const error of result.errors.filter(error => error.code !== 18003)) fragment.diagnostics.push({ code: "TSCONFIG", message: ts.flattenDiagnosticMessageText(error.messageText, " "), file: portable(relative(workspace.root, configPath)) });
          }
        }
        const program = ts.createProgram(inputs.map(file => file.absolute), options);
        const checker = program.getTypeChecker();
        for (const file of program.getSourceFiles()) {
          if (!sourceByPath.has(resolve(file.fileName))) continue;
          checkers.set(file, checker);
          if (!parsed.has(resolve(file.fileName))) parsed.set(resolve(file.fileName), file);
        }
        for (const error of program.getSyntacticDiagnostics()) if (error.file && sourceByPath.has(resolve(error.file.fileName))) fragment.diagnostics.push({ code: "TS_SYNTAX", message: ts.flattenDiagnosticMessageText(error.messageText, " "), file: sourceByPath.get(resolve(error.file.fileName))!.path, line: error.file.getLineAndCharacterOfPosition(error.start ?? 0).line + 1 });
      }
      const functions = new Map<string, GraphNode>();
      const nodes = new Map<string, GraphNode>();
      const key = (node: ts.Node) => `${resolve(node.getSourceFile().fileName)}@${node.getStart()}`;
      const source = (node: ts.Node) => sourceByPath.get(resolve(node.getSourceFile().fileName))!;
      const location = (node: ts.Node) => { const file = node.getSourceFile(); return { file: source(node).path, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, endLine: file.getLineAndCharacterOfPosition(node.end).line + 1 }; };
      const declaration = (node: ts.Node): ts.Declaration | undefined => {
        const checker = checkers.get(node.getSourceFile());
        if (!checker) return;
        let symbol = checker.getSymbolAtLocation(node);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      };
      const imported = (node: ts.Node): { module: string; name: string } | undefined => {
        const checker = checkers.get(node.getSourceFile());
        const symbol = checker?.getSymbolAtLocation(node);
        for (const decl of symbol?.declarations ?? []) {
          let cursor: ts.Node | undefined = decl;
          while (cursor && !ts.isImportDeclaration(cursor)) cursor = cursor.parent;
          if (cursor && ts.isImportDeclaration(cursor) && ts.isStringLiteral(cursor.moduleSpecifier)) return { module: cursor.moduleSpecifier.text, name: ts.isImportSpecifier(decl) ? (decl.propertyName ?? decl.name).text : ts.isImportClause(decl) ? "default" : "*" };
        }
      };
      const addNode: TypeScriptContext["addNode"] = (kind, label, node, overrides = {}) => {
        const input = source(node);
        const project = workspace.projects.find(project => project.id === input.projectId)!;
        const span = location(node);
        const id = overrides.id ?? nodeId(kind, input.path, span.line, `${label}#${node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).character + 1}`);
        const existing = nodes.get(id);
        if (existing) return existing;
        const directives = node.getSourceFile().statements.filter(ts.isExpressionStatement).map(statement => ts.isStringLiteral(statement.expression) ? statement.expression.text : "");
        const server = directives.includes("use server") || /\.server\.[cm]?[jt]sx?$/.test(input.path);
        const client = directives.includes("use client");
        const result: GraphNode = { id, kind, label, projectId: input.projectId, serviceId: input.serviceId, language: /\.[cm]?jsx?$/.test(input.path) ? "javascript" : "typescript", runtime: server ? "server" : client ? "browser" : project.runtime ?? "unknown", layer: server ? "service" : client ? "client" : project.layer ?? "unknown", ...span, ...overrides };
        nodes.set(id, result);
        fragment.nodes.push(result);
        return result;
      };
      const addEdge: TypeScriptContext["addEdge"] = (from, to, node, kind, confidence, evidence) => {
        const edge = { from: from.id, to: to.id, kind, confidence, evidence, file: location(node).file, line: location(node).line };
        fragment.edges.push({ id: edgeId(edge), ...edge });
      };
      for (const file of parsed.values()) walk(file, node => {
        if (!implemented(node)) return;
        const parent = node.parent;
        const name = ("name" in node && node.name ? node.name.getText(file) : ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) ? parent.name.getText(file) : ts.isCallExpression(parent) ? `${parent.expression.getText(file)} callback` : "callback");
        const symbol = addNode("function", name, node, { metrics: metrics(node, file) });
        functions.set(key(node), symbol);
        if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) functions.set(key(parent), symbol);
      });
      const target = (node: ts.Node): GraphNode | undefined => {
        if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return target(node.expression);
        const direct = functions.get(key(node));
        if (direct) return direct;
        const decl = declaration(node);
        return decl ? functions.get(key(decl)) : undefined;
      };
      const owner = (node: ts.Node): GraphNode => {
        let cursor: ts.Node | undefined = node.parent;
        while (cursor) { const found = functions.get(key(cursor)); if (found) return found; cursor = cursor.parent; }
        return addNode("entrypoint", `${source(node).path} (module)`, node.getSourceFile(), { id: `module:${source(node).path}`, properties: { entrypoint: "module-initialization" } });
      };
      const value: TypeScriptContext["value"] = (node, seen = new Set()) => {
        if (!node || seen.has(node)) return;
        const visited = new Set([...seen, node]);
        if (ts.isStringLiteralLike(node)) return node.text;
        if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => `${value(span.expression, visited) ?? "{param}"}${span.literal.text}`).join("");
        if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isAwaitExpression(node)) return value(node.expression, visited);
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          const left = value(node.left, visited), right = value(node.right, visited);
          return left === undefined && right === undefined ? undefined : `${left ?? "{param}"}${right ?? "{param}"}`;
        }
        const decl = declaration(node);
        if (decl && ts.isVariableDeclaration(decl) && decl.initializer) return value(decl.initializer, visited);
      };
      const context: TypeScriptContext = { workspace, files: [...parsed.values()], fragment, source, location, declaration, target, owner, value, imported, addNode, addEdge };
      const rules = ruleFactories.map(factory => factory(context));
      for (const rule of rules) rule.prepare?.();
      for (const file of parsed.values()) {
        walk(file, node => {
          if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
            let handled = false;
            if (ts.isCallExpression(node)) for (const rule of rules) if (rule.call?.(node)) handled = true;
            const called = target(node.expression);
            if (called) addEdge(owner(node), called, node, "call", "resolved", "typescript-symbol");
            for (const argument of handled ? [] : node.arguments ?? []) {
              const callback = target(argument);
              if (callback) addEdge(owner(node), callback, argument, "call", "inferred", "callback-reference");
            }
            if (!handled && !called && !ts.isNewExpression(node)) {
              const from = owner(node);
              fragment.unresolved.push({ from: from.id, file: source(node).path, line: location(node).line, expression: node.expression.getText(file).slice(0, 180), reason: "external-library-or-dynamic-call" });
            }
          } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const component = target(node.tagName);
            if (component) addEdge(owner(node), component, node, "call", "inferred", "jsx-component-reference");
          } else if (ts.isJsxExpression(node) && node.expression) {
            const callback = target(node.expression);
            if (callback) addEdge(owner(node), callback, node, "call", "inferred", "jsx-callback-reference");
          }
        });
        fragment.analyzedFiles.push(sourceByPath.get(resolve(file.fileName))!.path);
      }
      fragment.edges = [...new Map(fragment.edges.map(edge => [edge.id, edge])).values()];
      return fragment;
    },
  };
}
