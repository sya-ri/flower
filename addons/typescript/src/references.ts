import ts from "typescript";
import { walk, type TypeScriptContext } from "./index.ts";

/**
 * A capitalized function component bound directly by a declaration or a const initializer.
 */
export interface ComponentBinding {
  /**
   * The identifier naming the component in its module.
   */
  name: ts.Identifier;

  /**
   * The canonical declaration other modules' references resolve to.
   */
  declaration: ts.Declaration;
}

/**
 * Syntactic references between analyzed modules, for rules that decide whether code can run.
 * Only references in analyzed sources count; excluded files and dependency code are not read.
 */
export function sourceReferences(c: TypeScriptContext) {
  const components = new Map<ts.Node, ComponentBinding | undefined>();
  const references = new Map<ts.Declaration, boolean>();
  let importedFiles: Set<ts.SourceFile> | undefined;

  /**
   * The name binding a function directly, by declaration or a const initializer.
   */
  const functionName = (fn: ts.Node): ts.Identifier | undefined => {
    if (ts.isFunctionDeclaration(fn)) return fn.name;
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return;
    const declaration = fn.parent;
    return ts.isVariableDeclaration(declaration) &&
      declaration.initializer === fn &&
      ts.isIdentifier(declaration.name) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const
      ? declaration.name
      : undefined;
  };

  /**
   * Whether the module exports the declaration as its default export, which a framework may load.
   */
  const defaultExported = (name: ts.Identifier, declaration: ts.Declaration): boolean =>
    (ts.isFunctionDeclaration(declaration) &&
      !!ts
        .getModifiers(declaration)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) ||
    name
      .getSourceFile()
      .statements.some(
        (statement) =>
          (ts.isExportAssignment(statement) &&
            !statement.isExportEquals &&
            ts.isIdentifier(statement.expression) &&
            c.binding(statement.expression) === declaration) ||
          (ts.isExportDeclaration(statement) &&
            !statement.moduleSpecifier &&
            !!statement.exportClause &&
            ts.isNamedExports(statement.exportClause) &&
            statement.exportClause.elements.some(
              (element) =>
                element.name.text === "default" &&
                (element.propertyName ?? element.name).getText() === name.text,
            )),
      );

  return {
    /**
     * The component a function implements when JSX could render it by name and the module does
     * not default-export it. JSX treats only capitalized tags as components.
     */
    component(fn: ts.Node): ComponentBinding | undefined {
      if (components.has(fn)) return components.get(fn);
      const name = functionName(fn);
      const declaration = name && /^[A-Z]/.test(name.text) ? c.binding(name) : undefined;
      const found =
        name && declaration && !defaultExported(name, declaration)
          ? { name, declaration }
          : undefined;
      components.set(fn, found);
      return found;
    },

    /**
     * Whether an analyzed identifier other than the declaration and module specifiers reads it,
     * such as a JSX tag or a value passed to a route table.
     */
    referenced({ name, declaration }: ComponentBinding): boolean {
      const known = references.get(declaration);
      if (known !== undefined) return known;
      let found = false;
      for (const file of c.files) {
        if (found) break;
        if (!file.text.includes(name.text)) continue;
        walk(file, (node) => {
          if (
            found ||
            !ts.isIdentifier(node) ||
            node === name ||
            node.text !== name.text ||
            ts.isImportSpecifier(node.parent) ||
            ts.isImportClause(node.parent) ||
            ts.isExportSpecifier(node.parent)
          )
            return;
          if (c.binding(node) === declaration) found = true;
        });
      }
      references.set(declaration, found);
      return found;
    },

    /**
     * Whether another analyzed module statically imports or re-exports a binding of the module.
     */
    imported(file: ts.SourceFile): boolean {
      if (!importedFiles) {
        const found = new Set<ts.SourceFile>();
        for (const source of c.files)
          for (const statement of source.statements) {
            const names: ts.Node[] = [];
            if (ts.isImportDeclaration(statement) && statement.importClause) {
              const clause = statement.importClause;
              if (clause.name) names.push(clause.name);
              if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))
                names.push(clause.namedBindings.name);
              else if (clause.namedBindings)
                names.push(...clause.namedBindings.elements.map((element) => element.name));
            } else if (
              ts.isExportDeclaration(statement) &&
              statement.moduleSpecifier &&
              statement.exportClause &&
              ts.isNamedExports(statement.exportClause)
            )
              names.push(...statement.exportClause.elements.map((element) => element.name));
            for (const name of names) {
              const target = c.binding(name)?.getSourceFile();
              if (target && target !== source) found.add(target);
            }
          }
        importedFiles = found;
      }
      return importedFiles.has(file);
    },

    /**
     * The first reason an enclosing component gives for never running the node.
     */
    enclosing(
      node: ts.Node,
      reason: (component: ComponentBinding) => string | undefined,
    ): string | undefined {
      for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
        if (!ts.isFunctionLike(scope)) continue;
        const component = this.component(scope);
        const found = component && reason(component);
        if (found) return found;
      }
      return undefined;
    },
  };
}
