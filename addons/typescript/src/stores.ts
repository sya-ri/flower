import ts from "typescript";
import type { TypeScriptContext, TypeScriptRule } from "./index.ts";

/**
 * Operations a store contract can assign to a client method.
 */
const storeOperations = new Set(["read", "write", "delete"]);

/**
 * A store contract names a client package whose method calls read or write one store, for clients
 * whose declarations are missing or do not describe the storage behind them.
 */
interface StoreContract {
  /**
   * Package specifier whose imported value, or a value it creates, is the client.
   */
  module: string;

  /**
   * Store node name shared by every matched call.
   */
  store: string;

  /**
   * Storage model, such as key-value or document; defaults to key-value.
   */
  storage?: string;

  /**
   * Client method names and the store operation each performs. A `*` in a name matches any
   * characters, such as `get*`; an exact name takes precedence over a pattern.
   */
  operations: Record<string, string>;
}

/**
 * The operation a contract assigns to a method name, preferring an exact name over a pattern.
 */
function operationOf(contract: StoreContract, method: string): string | undefined {
  if (Object.hasOwn(contract.operations, method)) return contract.operations[method];
  for (const [name, operation] of Object.entries(contract.operations))
    if (
      name.includes("*") &&
      new RegExp(
        `^${name
          .split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*")}$`,
      ).test(method)
    )
      return operation;
}

/**
 * Validate configuration before matching any application calls.
 */
function contracts(input: unknown): StoreContract[] {
  if (input === undefined) return [];
  /**
   * Names must be explicit; no wildcard contracts are inferred.
   */
  const text = (value: unknown) => typeof value === "string" && value.length > 0;
  if (
    !Array.isArray(input) ||
    !input.every(
      (item) =>
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        text(item.module) &&
        text(item.store) &&
        (item.storage === undefined || text(item.storage)) &&
        item.operations &&
        typeof item.operations === "object" &&
        !Array.isArray(item.operations) &&
        Object.keys(item.operations).length > 0 &&
        Object.values(item.operations).every(
          (operation) => typeof operation === "string" && storeOperations.has(operation),
        ),
    )
  )
    throw new Error("Invalid store contract");
  const methods = input.flatMap((item: StoreContract) =>
    Object.keys(item.operations).map((method) => JSON.stringify([item.module, method])),
  );
  if (new Set(methods).size !== methods.length) throw new Error("Duplicate store contract method");
  return input;
}

/**
 * Connect configured client method calls to the store they read or write.
 */
export function storeContractRules(c: TypeScriptContext, input?: unknown): TypeScriptRule {
  const definitions = contracts(input);

  /**
   * The contract and operation of a client method call.
   */
  function match(node: ts.CallExpression) {
    const access = node.expression;
    if (!definitions.length || !ts.isPropertyAccessExpression(access)) return;
    const method = access.name.text;
    const candidates = definitions.filter((contract) => operationOf(contract, method));
    if (!candidates.length) return;
    const module = c.imported(access.expression)?.module ?? c.untypedModule(access.expression);
    const contract = candidates.find((item) => item.module === module);
    return contract && { contract, operation: operationOf(contract, method)! };
  }

  return {
    id: "store-contracts",
    /**
     * A matched method call reaches the configured store instead of an unknown library member.
     */
    call(node) {
      // Later applications of a curried client call, such as `client.read(key)(options)`, complete
      // the operation the method call started.
      for (
        let callee: ts.Expression = node.expression;
        ts.isCallExpression(callee) || ts.isParenthesizedExpression(callee);
        callee = callee.expression
      )
        if (ts.isCallExpression(callee) && match(callee)) return true;
      const matched = match(node);
      if (!matched) return false;
      const { contract, operation } = matched;
      // The store belongs to no source project; the workspace root owns it for every client.
      const root = c.workspace.services.find((service) => service.root === ".");
      const store = c.addNode("store", contract.store, node, {
        id: `store:configured:${contract.store}`,
        layer: "data",
        projectId: "project:.",
        ...(root ? { serviceId: root.id } : {}),
        properties: {
          sourceRole: "reference",
          storage: contract.storage ?? "key-value",
          resourceIdentity: contract.store,
          libraryModule: contract.module,
        },
      });
      c.addEdge(c.owner(node), store, node, operation, "inferred", "configured-store-contract");
      return true;
    },
  };
}
