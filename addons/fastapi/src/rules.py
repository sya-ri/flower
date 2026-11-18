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
    routers, lexical_routers, factories = {}, {}, {}

    def supplied_argument(call, argument, index):
        """Locate an explicitly supplied positional or named argument without evaluating spreads."""
        if any(isinstance(item, ast.Starred) for item in call.args) or any(item.arg is None for item in call.keywords):
            return None
        return next((item.value for item in call.keywords if item.arg == argument.arg), call.args[index] if index < len(call.args) else None)

    def router_symbol(path, node, scope):
        """Distinguish factory-local routers even when their variable names coincide."""
        if isinstance(node, ast.Name):
            local = lexical_routers.get((id(scope), node.id))
            if local:
                return local
        return qualified(path, node)

    def factory_prefix(path, call, definition_path, scope, expression):
        """Bind a router prefix to a captured factory argument or its declared default."""
        if not isinstance(expression, ast.Name) or expression.id not in c.input_parameters(scope):
            return ''
        positional = [*scope.args.posonlyargs, *scope.args.args]
        defaults = [None] * (len(positional) - len(scope.args.defaults)) + scope.args.defaults + scope.args.kw_defaults
        for index, (argument, default) in enumerate(zip([*positional, *scope.args.kwonlyargs], defaults)):
            if argument.arg != expression.id:
                continue
            if any(isinstance(item, ast.Starred) for item in call.args) or any(item.arg is None for item in call.keywords):
                return None
            supplied = supplied_argument(call, argument, index)
            return value(path, supplied) if supplied is not None else value(definition_path, default)
        return None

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
        for path, tree in trees.items():
            for node in ast.walk(tree):
                if not isinstance(node, (ast.Assign, ast.AnnAssign)):
                    continue
                initializer = node.value
                if not isinstance(initializer, ast.Call) or qualified(path, initializer.func) not in ('fastapi.FastAPI', 'fastapi.APIRouter'):
                    continue
                prefix = next((item.value for item in initializer.keywords if item.arg == 'prefix'), None)
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                scope = c.variable_scope(node)
                for target in targets:
                    if not isinstance(target, ast.Name):
                        continue
                    if isinstance(scope, ast.Module):
                        routers[f'{modules[path]}.{target.id}'] = {'prefix': value(path, prefix) or '', 'parents': []}
                    elif isinstance(scope, ast.FunctionDef):
                        key = f"{functions[id(scope)]['id']}::{target.id}"
                        lexical_routers[id(scope), target.id] = key
                        dynamic = isinstance(prefix, ast.Name) and prefix.id in c.input_parameters(scope)
                        routers[key] = {'prefix': '' if dynamic else value(path, prefix) or '', 'parents': []}
                        last = scope.body[-1]
                        if isinstance(last, ast.Return) and isinstance(last.value, ast.Name) and last.value.id == target.id:
                            returns = [item for item in ast.walk(scope) if isinstance(item, ast.Return) and c.variable_scope(item) is scope]
                            assigned = [item for item in ast.walk(scope) if isinstance(item, ast.Name) and item.id == target.id and isinstance(item.ctx, (ast.Store, ast.Del)) and c.variable_scope(item) is scope]
                            if len(returns) == 1 and len(assigned) == 1:
                                factories[functions[id(scope)]['id']] = (key, path, scope, prefix)
        helper_mounts = {}
        for path, tree in trees.items():
            for node in ast.walk(tree):
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and (node.func.attr == 'include_router') and node.args:
                    scope = c.variable_scope(node)
                    parent = router_symbol(path, node.func.value, scope)
                    child = router_symbol(path, node.args[0], scope)
                    relative_prefix = ''
                    if isinstance(node.args[0], ast.Call):
                        call = node.args[0]
                        callee = symbol(path, call.func, functions.get(id(scope)))
                        factory = factories.get(callee['id']) if callee else None
                        if factory:
                            child, definition_path, definition, expression = factory
                            relative_prefix = factory_prefix(path, call, definition_path, definition, expression)
                    if child not in routers:
                        continue
                    prefix = next((value(path, item.value) for item in node.keywords if item.arg == 'prefix'), '')
                    if prefix is None or relative_prefix is None:
                        continue
                    prefix = '/'.join(('/' + prefix.lstrip('/')).rstrip('/') for prefix in (prefix, relative_prefix))
                    if parent in routers:
                        routers[child]['parents'].append((parent, prefix))
                    elif isinstance(node.func.value, ast.Name):
                        scope = c.variable_scope(node)
                        receiver = node.func.value.id
                        if receiver not in c.input_parameters(scope):
                            continue
                        args = [*scope.args.posonlyargs, *scope.args.args, *scope.args.kwonlyargs]
                        for index, argument in enumerate(args):
                            if argument.arg == receiver:
                                helper_mounts.setdefault(functions[id(scope)]['id'], []).append((argument, index, child, prefix))
        if helper_mounts:
            for path, tree in trees.items():
                for call in ast.walk(tree):
                    if not isinstance(call, ast.Call):
                        continue
                    helper = symbol(path, call.func, functions.get(id(c.variable_scope(call))))
                    if not helper or helper['id'] not in helper_mounts:
                        continue
                    for argument, index, child, prefix in helper_mounts[helper['id']]:
                        parent = router_symbol(path, supplied_argument(call, argument, index), c.variable_scope(call))
                        if parent in routers and (parent, prefix) not in routers[child]['parents']:
                            routers[child]['parents'].append((parent, prefix))
        for path, tree in trees.items():
            for node in ast.walk(tree):
                if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                for decorator in node.decorator_list:
                    if not isinstance(decorator, ast.Call) or not isinstance(decorator.func, ast.Attribute) or (not decorator.args):
                        continue
                    key, method = (router_symbol(path, decorator.func.value, c.variable_scope(node)), decorator.func.attr.upper())
                    endpoint_path = value(path, decorator.args[0])
                    if key not in routers or method not in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS') or endpoint_path is None:
                        continue
                    functions[id(node)]['layer'] = 'service'
                    context = {'name': 'server', 'confidence': 'resolved', 'evidence': 'fastapi-route-handler', **span(path, decorator)}
                    functions[id(node)].setdefault('executionContexts', []).append(context)
                    for prefix in prefixes(key):
                        full_path = '/' + '/'.join((part.strip('/') for part in (prefix, endpoint_path) if part.strip('/')))
                        registered_path = full_path + '/' if full_path != '/' and endpoint_path.endswith('/') else full_path
                        handler = functions[id(node)]
                        api = add_node(path, decorator, 'api', f'{method} {full_path}', runtime='python', layer='service', endpoint={'protocol': 'http', 'method': method, 'path': registered_path}, properties={'httpHandlerId': handler['id']})
                        edge(api, handler, path, decorator, evidence='fastapi-route-handler')
                        for argument in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]:
                            for dependency in dependencies(path, argument.annotation):
                                edge(api, dependency, path, argument, evidence='fastapi-annotated-dependency')
                        for default in [*node.args.defaults, *node.args.kw_defaults]:
                            if isinstance(default, ast.Call) and qualified(path, default.func) == 'fastapi.Depends' and default.args:
                                dependency = symbol(path, default.args[0])
                                if dependency:
                                    edge(api, dependency, path, default, evidence='fastapi-dependency')
    return SimpleNamespace(prepare=prepare)
