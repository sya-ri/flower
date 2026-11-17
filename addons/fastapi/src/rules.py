"""Optional fastapi evidence rules over the shared Python syntax context."""
import ast
import re
from types import SimpleNamespace

def create_rule(c):
    """Build an isolated rule instance for one captured analysis pass."""
    result, files, modules, trees = (c.result, c.files, c.modules, c.trees)
    classes, bindings, functions = (c.classes, c.bindings, c.functions)
    qualified, value, symbol = (c.qualified, c.value, c.symbol)
    add_node, edge, span = (c.add_node, c.edge, c.span)
    routers = {}

    def dependencies(path, node, seen=None):
        """Follow Annotated aliases to explicitly registered FastAPI dependency callables."""
        if node is None:
            return []
        seen = set() if seen is None else seen
        name = qualified(path, node)
        if name in bindings and name not in seen:
            target_path, target = bindings[name]
            return dependencies(target_path, target, seen | {name})
        if isinstance(node, ast.Call) and qualified(path, node.func) == 'fastapi.Depends' and node.args:
            target = symbol(path, node.args[0])
            return [target] if target else []
        return [target for child in ast.iter_child_nodes(node) for target in dependencies(path, child, seen)]

    def prefixes(key, seen=None):
        """Expand router mount ancestry into static URL prefixes while stopping cycles."""
        seen = set() if seen is None else seen
        if key in seen:
            result['diagnostics'].append({'code': 'ROUTER_CYCLE', 'message': 'Cyclic FastAPI router mount'})
            return []
        router = routers[key]
        if not router['parents']:
            return [router['prefix']]
        return ['/'.join((base.rstrip('/'), prefix.strip('/'), router['prefix'].strip('/'))).replace('//', '/') for parent, prefix in router['parents'] for base in prefixes(parent, seen | {key})]

    def prepare():
        """Register FastAPI routers, mount prefixes, handlers, and injected dependencies."""
        for path in trees:
            for name, initializer in c.assignments[path].items():
                if not isinstance(initializer, ast.Call) or qualified(path, initializer.func) not in ('fastapi.FastAPI', 'fastapi.APIRouter'):
                    continue
                options = {item.arg: value(path, item.value) for item in initializer.keywords}
                routers[f'{modules[path]}.{name}'] = {'prefix': options.get('prefix') or '', 'parents': []}
        for path, tree in trees.items():
            for node in ast.walk(tree):
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and (node.func.attr == 'include_router') and node.args:
                    parent, child = (qualified(path, node.func.value), qualified(path, node.args[0]))
                    if parent in routers and child in routers:
                        prefix = next((value(path, item.value) for item in node.keywords if item.arg == 'prefix'), '') or ''
                        routers[child]['parents'].append((parent, prefix))
        for path, tree in trees.items():
            for node in ast.walk(tree):
                if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                for decorator in node.decorator_list:
                    if not isinstance(decorator, ast.Call) or not isinstance(decorator.func, ast.Attribute) or (not decorator.args):
                        continue
                    key, method = (qualified(path, decorator.func.value), decorator.func.attr.upper())
                    endpoint_path = value(path, decorator.args[0])
                    if key not in routers or method not in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS') or endpoint_path is None:
                        continue
                    functions[id(node)]['layer'] = 'service'
                    context = {'name': 'server', 'confidence': 'resolved', 'evidence': 'fastapi-route-handler', **span(path, decorator)}
                    functions[id(node)].setdefault('executionContexts', []).append(context)
                    for prefix in prefixes(key):
                        full_path = '/' + '/'.join((part.strip('/') for part in (prefix, endpoint_path) if part.strip('/')))
                        api = add_node(path, decorator, 'api', f'{method} {full_path}', runtime='python', layer='service', endpoint={'protocol': 'http', 'method': method, 'path': full_path})
                        edge(api, functions[id(node)], path, decorator, evidence='fastapi-route-handler')
                        for argument in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]:
                            for dependency in dependencies(path, argument.annotation):
                                edge(api, dependency, path, argument, evidence='fastapi-annotated-dependency')
                        for default in [*node.args.defaults, *node.args.kw_defaults]:
                            if isinstance(default, ast.Call) and qualified(path, default.func) == 'fastapi.Depends' and default.args:
                                dependency = symbol(path, default.args[0])
                                if dependency:
                                    edge(api, dependency, path, default, evidence='fastapi-dependency')
    return SimpleNamespace(prepare=prepare)
