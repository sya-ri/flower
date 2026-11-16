"""Extract static evidence with Python's AST; analyzed code is never imported."""

import ast
import json
import re
import sys


def analyze(context):
    """Produce the same portable fragment as any external language add-on."""
    result = {key: [] for key in ("nodes", "edges", "requests", "diagnostics", "unresolved", "analyzedFiles")}
    nodes, functions, names, imports, assignments, routers, clients, tables = {}, {}, {}, {}, {}, {}, {}, {}
    modules, trees, files = {}, {}, {item["path"]: item for item in context["files"]}
    projects = {item["id"]: item for item in context["projects"]}

    def span(path, node):
        """Convert Python UTF-8 AST positions to portable one-based UTF-16 source ranges."""
        line = getattr(node, "lineno", 1)
        end_line = getattr(node, "end_lineno", line)
        lines = files[path]["text"].splitlines()
        def column(number, offset):
            """Translate a byte offset on one source line to an exclusive or inclusive UTF-16 column."""
            text = lines[number - 1] if 0 < number <= len(lines) else ""
            prefix = text.encode("utf-8")[:offset].decode("utf-8", errors="ignore")
            return len(prefix.encode("utf-16-le")) // 2 + 1
        return {"file": path, "line": line, "column": column(line, getattr(node, "col_offset", 0)), "endLine": end_line, "endColumn": column(end_line, getattr(node, "end_col_offset", 0))}

    def add_node(path, node, kind, label, **overrides):
        """Register a source-owned definition once and return its portable graph identity."""
        source, location = files[path], span(path, node)
        project = projects[source["projectId"]]
        identity = overrides.pop("id", f"{kind}:{path}:{location['line']}:{label}#{getattr(node, 'col_offset', 0) + 1}")
        if identity not in nodes:
            item = {"id": identity, "kind": kind, "label": label, "language": "python", "projectId": source["projectId"], "serviceId": source["serviceId"], "runtime": project.get("runtime", "python"), "layer": project.get("layer", "unknown"), **location, **overrides}
            if item["runtime"] == "unknown":
                item["runtime"] = "python"
            nodes[identity] = item
            result["nodes"].append(item)
        return nodes[identity]

    def edge(source, target, path, node, kind="call", evidence="python-symbol", confidence="resolved"):
        """Retain the source occurrence and confidence for a dependency between two nodes."""
        line = getattr(node, "lineno", 1)
        item = {"from": source["id"], "to": target["id"], "kind": kind, "confidence": confidence, "evidence": evidence, **span(path, node)}
        item["id"] = f"{item['from']}>{item['to']}:{path}:{line}:{item['column']}:{kind}"
        result["edges"].append(item)

    def module_name(path):
        """Derive an import identity relative to the owning source project."""
        root = projects[files[path]["projectId"]]["root"]
        local = path if root == "." else path[len(root) + 1:]
        if local.startswith("src/"):
            local = local[4:]
        return re.sub(r"(?:/__init__)?\.py$", "", local).replace("/", ".")

    def qualified(path, node):
        """Resolve supported names and attributes through recorded import aliases."""
        if isinstance(node, ast.Name):
            return imports[path].get(node.id, f"{modules[path]}.{node.id}")
        if isinstance(node, ast.Attribute):
            base = qualified(path, node.value)
            return f"{base}.{node.attr}" if base else None
        return None

    def value(path, node, seen=None):
        """Recover supported static values without evaluating project code or recursive assignments."""
        if node is None:
            return None
        seen = set() if seen is None else seen
        if id(node) in seen:
            return None
        seen = seen | {id(node)}
        if isinstance(node, ast.Constant) and isinstance(node.value, (str, int, float)):
            return str(node.value)
        if isinstance(node, ast.JoinedStr):
            return "".join(str(item.value) if isinstance(item, ast.Constant) else value(path, item.value, seen) or "{param}" for item in node.values)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            left, right = value(path, node.left, seen), value(path, node.right, seen)
            return None if left is None and right is None else (left or "{param}") + (right or "{param}")
        if isinstance(node, ast.Name):
            return value(path, assignments[path].get(node.id), seen)
        return None

    def symbol(path, node, owner=None):
        """Find a known implementation, including methods reached through self or cls."""
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id in ("self", "cls") and owner:
            parent = owner["label"].rsplit(".", 1)[0]
            return names.get(f"{modules[path]}.{parent}.{node.attr}")
        return names.get(qualified(path, node))

    def counts(node):
        """Count syntax metrics while excluding nested implementations from the current function."""
        branches = transforms = 0
        pending = list(ast.iter_child_nodes(node))
        while pending:
            child = pending.pop()
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
                continue
            if isinstance(child, (ast.If, ast.IfExp, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler, ast.Match, ast.comprehension, ast.BoolOp)):
                branches += 1
            if isinstance(child, ast.Call) and ((isinstance(child.func, ast.Name) and child.func.id in ("map", "filter", "sorted")) or isinstance(child.func, ast.Attribute) and child.func.attr in ("sort", "filter", "map")):
                transforms += 1
            pending.extend(ast.iter_child_nodes(child))
        return {"lines": getattr(node, "end_lineno", node.lineno) - node.lineno + 1, "branches": branches, "dataTransforms": transforms}

    def definitions(path, node, prefix=""):
        """Register function definitions and declared storage resources before resolving calls."""
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                label = f"{prefix}{child.name}"
                item = add_node(path, child, "function", label, metrics=counts(child))
                functions[id(child)] = item
                names[f"{modules[path]}.{label}"] = item
                definitions(path, child, f"{label}.")
            elif isinstance(child, ast.ClassDef):
                label = f"{prefix}{child.name}"
                for statement in child.body:
                    if isinstance(statement, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "__tablename__" for target in statement.targets):
                        table_name = value(path, statement.value)
                        if table_name:
                            tables[f"{modules[path]}.{label}"] = add_node(path, child, "store", table_name, runtime="database", layer="data", properties={"storage": "table", "extractor": "python-tablename"})
                definitions(path, child, f"{label}.")
            else:
                definitions(path, child, prefix)

    for path, source in files.items():
        try:
            trees[path] = ast.parse(source["text"], filename=path)
        except SyntaxError as error:
            result["diagnostics"].append({"code": "PYTHON_SYNTAX", "message": error.msg, "file": path, "line": error.lineno or 1})
            continue
        modules[path], imports[path], assignments[path] = module_name(path), {}, {}
        for node in ast.walk(trees[path]):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imports[path][alias.asname or alias.name.split(".")[0]] = alias.name if alias.asname else alias.name.split(".")[0]
            elif isinstance(node, ast.ImportFrom):
                base = node.module or ""
                if node.level:
                    package = modules[path] if path.endswith("/__init__.py") else modules[path].rsplit(".", 1)[0] if "." in modules[path] else ""
                    parts = package.split(".") if package else []
                    base = ".".join(parts[:len(parts) - node.level + 1] + ([base] if base else []))
                for alias in node.names:
                    imports[path][alias.asname or alias.name] = f"{base}.{alias.name}".strip(".")
            elif isinstance(node, ast.Assign):
                for target in node.targets:
                    if isinstance(target, ast.Name):
                        assignments[path][target.id] = node.value
        definitions(path, trees[path])

    for path in trees:
        for name, initializer in assignments[path].items():
            if not isinstance(initializer, ast.Call):
                continue
            constructor = qualified(path, initializer.func)
            options = {item.arg: value(path, item.value) for item in initializer.keywords}
            if constructor in ("fastapi.FastAPI", "fastapi.APIRouter"):
                routers[f"{modules[path]}.{name}"] = {"prefix": options.get("prefix") or "", "parents": []}
            elif constructor in ("httpx.Client", "httpx.AsyncClient", "requests.Session"):
                clients[f"{modules[path]}.{name}"] = options.get("base_url") or ""
    for path, tree in trees.items():
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "include_router" and node.args:
                parent, child = qualified(path, node.func.value), qualified(path, node.args[0])
                if parent in routers and child in routers:
                    prefix = next((value(path, item.value) for item in node.keywords if item.arg == "prefix"), "") or ""
                    routers[child]["parents"].append((parent, prefix))

    def prefixes(key, seen=None):
        """Expand router mount ancestry into static URL prefixes while stopping cycles."""
        seen = set() if seen is None else seen
        if key in seen:
            result["diagnostics"].append({"code": "ROUTER_CYCLE", "message": "Cyclic FastAPI router mount"})
            return []
        router = routers[key]
        if not router["parents"]:
            return [router["prefix"]]
        return ["/".join((base.rstrip("/"), prefix.strip("/"), router["prefix"].strip("/"))).replace("//", "/") for parent, prefix in router["parents"] for base in prefixes(parent, seen | {key})]

    for path, tree in trees.items():
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for decorator in node.decorator_list:
                if not isinstance(decorator, ast.Call) or not isinstance(decorator.func, ast.Attribute) or not decorator.args:
                    continue
                key, method = qualified(path, decorator.func.value), decorator.func.attr.upper()
                endpoint_path = value(path, decorator.args[0])
                if key not in routers or method not in ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS") or endpoint_path is None:
                    continue
                functions[id(node)]["layer"] = "service"
                for prefix in prefixes(key):
                    full_path = "/" + "/".join(part.strip("/") for part in (prefix, endpoint_path) if part.strip("/"))
                    api = add_node(path, decorator, "api", f"{method} {full_path}", runtime="python", layer="service", endpoint={"protocol": "http", "method": method, "path": full_path})
                    edge(api, functions[id(node)], path, decorator, evidence="fastapi-route-handler")
                    for default in [*node.args.defaults, *node.args.kw_defaults]:
                        if isinstance(default, ast.Call) and qualified(path, default.func) == "fastapi.Depends" and default.args:
                            dependency = symbol(path, default.args[0])
                            if dependency:
                                edge(api, dependency, path, default, evidence="fastapi-dependency")

    class Calls(ast.NodeVisitor):
        """Keep call sites with their lexical owner, including nested definitions."""

        def __init__(self, path):
            """Keep the source path, lexical owner, and parameter shadowing local to this traversal."""
            self.path, self.owner, self.parameters = path, None, set()

        def source(self, node):
            """Return the enclosing function or materialize a module-initialization entry point."""
            return self.owner or add_node(self.path, trees[self.path], "entrypoint", f"{self.path} (module)", id=f"module:{self.path}", properties={"entrypoint": "module-initialization"})

        def visit_FunctionDef(self, node):
            """Traverse a function body with its own owner and parameter-shadowing scope."""
            previous, parameters = self.owner, self.parameters
            self.owner = functions[id(node)]
            self.parameters = {item.arg for item in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]}
            for statement in node.body:
                self.visit(statement)
            self.owner, self.parameters = previous, parameters

        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_Call(self, node):
            """Extract symbol, network, storage, and callback evidence with the original call site."""
            path = self.path
            qualified_name = qualified(path, node.func) or ""
            name = node.func.attr if isinstance(node.func, ast.Attribute) else node.func.id if isinstance(node.func, ast.Name) else ""
            target = None if isinstance(node.func, ast.Name) and node.func.id in self.parameters else symbol(path, node.func, self.owner)
            handled = False
            if target:
                edge(self.source(node), target, path, node)
                handled = True
            client_base = clients.get(qualified(path, node.func.value)) if isinstance(node.func, ast.Attribute) else None
            if (qualified_name.startswith(("requests.", "httpx.")) or client_base is not None) and name.lower() in ("get", "post", "put", "patch", "delete", "head", "options", "request"):
                method = (value(path, node.args[0]) if node.args else None) if name == "request" else name.upper()
                offset = 1 if name == "request" else 0
                address = value(path, node.args[offset]) if len(node.args) > offset else next((value(path, keyword.value) for keyword in node.keywords if keyword.arg == "url"), None)
                if client_base and address and address.startswith("/"):
                    address = client_base.rstrip("/") + address
                result["requests"].append({"from": self.source(node)["id"], "protocol": "http", "method": method or "UNKNOWN", "address": address or "{dynamic}", "serviceId": files[path]["serviceId"], "evidence": "python-http-client", **span(path, node)})
                handled = True
            if qualified_name in ("sqlalchemy.select", "sqlalchemy.insert", "sqlalchemy.update", "sqlalchemy.delete") and node.args:
                resource = tables.get(qualified(path, node.args[0]))
                if resource:
                    edge(self.source(node), resource, path, node, "read" if name == "select" else "write", "sqlalchemy-model-reference", "inferred")
                    handled = True
            if name in ("execute", "executemany", "query") and node.args:
                sql = value(path, node.args[0])
                if sql and re.match(r"\s*(SELECT|INSERT|UPDATE|DELETE)\b", sql, re.I):
                    write = bool(re.match(r"\s*(INSERT|UPDATE|DELETE)\b", sql, re.I))
                    for table_name in re.findall(r'\b(?:FROM|JOIN|UPDATE|INTO)\s+["`\[]?([\w.]+)', sql, re.I):
                        candidates = [item for item in tables.values() if item["label"] == table_name and item["projectId"] == files[path]["projectId"]]
                        resource = candidates[0] if len(candidates) == 1 else add_node(path, node, "store", table_name, id=f"store:sql:{files[path]['serviceId']}:{table_name}", runtime="database", layer="data", properties={"storage": "table", "sourceRole": "reference"})
                        edge(self.source(node), resource, path, node, "write" if write else "read", "sql-literal-table", "inferred")
                    handled = True
            if self.owner:
                for argument in node.args:
                    callback = symbol(path, argument, self.owner)
                    if callback:
                        edge(self.owner, callback, path, argument, evidence="python-callback-reference", confidence="inferred")
                if not handled:
                    result["unresolved"].append({"from": self.owner["id"], "expression": ast.unparse(node.func)[:180], "reason": "external-library-or-dynamic-call", **span(path, node)})
            self.generic_visit(node)

    for path, tree in trees.items():
        Calls(path).visit(tree)
        result["analyzedFiles"].append(path)
    result["edges"] = list({item["id"]: item for item in result["edges"]}.values())
    return result


def main():
    """The worker is also a standalone implementation of the add-on protocol."""
    context = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    if context.get("protocolVersion") != 1:
        raise ValueError("Expected protocolVersion 1")
    sys.stdout.buffer.write(json.dumps({"protocolVersion": 1, "analysis": analyze(context)}, ensure_ascii=False).encode("utf-8"))


if __name__ == "__main__":
    main()
