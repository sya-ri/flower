"""Optional python-http evidence rules over the shared Python syntax context."""
import ast
from functools import cache
from types import SimpleNamespace

def create_rule(c):
    """Build an isolated rule instance for one captured analysis pass."""
    result, files, modules, trees = (c.result, c.files, c.modules, c.trees)
    qualified, value, span = (c.qualified, c.value, c.span)
    clients, local_clients, local_options, local_stack = {}, {}, {}, []
    constructors = ('httpx.Client', 'httpx.AsyncClient', 'requests.Session')

    def prepare():
        """Recover static base addresses from supported Python HTTP client declarations."""
        for path in trees:
            for name, initializer in c.assignments[path].items():
                if isinstance(initializer, ast.Call) and qualified(path, initializer.func) in constructors:
                    clients[f'{modules[path]}.{name}'] = next((value(path, item.value) for item in initializer.keywords if item.arg == 'base_url'), '') or ''

    def begin_file(path):
        """Keep temporary receiver and options bindings local to their source file."""
        local_clients.clear()
        local_options.clear()
        local_stack.clear()

    def enter_function(path, node):
        """Recognize client parameters whose annotation and binding are stable in the body."""
        local_stack.append((dict(local_clients), dict(local_options)))
        local_clients.clear()
        local_options.clear()
        stable = c.input_parameters(node)
        for argument in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]:
            if argument.arg in stable and c.stable_reference(path, argument.annotation) in constructors:
                local_clients[argument.arg] = ''

    def leave_function(path, node):
        """Restore the enclosing flow after analyzing a nested function."""
        previous_clients, previous_options = local_stack.pop()
        local_clients.clear()
        local_clients.update(previous_clients)
        local_options.clear()
        local_options.update(previous_options)

    def client_base(path, initializer):
        """Capture the selected HTTP constructor and its optional URL base."""
        if isinstance(initializer, ast.Call) and c.stable_reference(path, initializer.func) in constructors:
            return next((value(path, item.value) for item in initializer.keywords if item.arg == 'base_url'), None) or ''
        return None

    @cache
    def safe_options(scope, name):
        """Accept a single local mapping when its URL and method cannot be replaced through another reference."""
        if not isinstance(scope, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return False
        writes = 0
        for node in ast.walk(scope):
            if not isinstance(node, ast.Name) or node.id != name:
                continue
            if c.variable_scope(node) is not scope:
                return False
            if isinstance(node.ctx, (ast.Store, ast.Del)):
                writes += 1
                continue
            parent = c.parents.get(id(node))
            if isinstance(parent, ast.keyword) and parent.arg is None:
                continue
            if (isinstance(parent, ast.Subscript) and parent.value is node and
                    isinstance(parent.slice, ast.Constant) and parent.slice.value not in ('url', 'method')):
                continue
            return False
        return writes == 1

    def assign(path, node):
        """Keep explicit options and invalidate aliases mutated through an opaque key."""
        base = client_base(path, node.value)
        for target in node.targets:
            if isinstance(target, ast.Name):
                local_options.pop(target.id, None)
                local_clients.pop(target.id, None)
                if base is not None:
                    local_clients[target.id] = base
                if (isinstance(node.value, ast.Dict) and safe_options(c.variable_scope(target), target.id)
                        and all(isinstance(key, ast.Constant) and isinstance(key.value, str) for key in node.value.keys)):
                    local_options[target.id] = {key.value: option for key, option in zip(node.value.keys, node.value.values)}
            elif isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name) and target.value.id in local_options:
                if not isinstance(target.slice, ast.Constant) or target.slice.value in ('url', 'method'):
                    local_options.pop(target.value.id, None)

    def bind_context(path, item, is_async):
        """Track supported clients created by a context manager."""
        target = item.optional_vars
        if isinstance(target, ast.Name):
            local_clients.pop(target.id, None)
            base = client_base(path, item.context_expr)
            if base is not None:
                local_clients[target.id] = base

    def unbind_context(path, item):
        """Stop attributing calls to a client when its managed block has ended."""
        if isinstance(item.optional_vars, ast.Name):
            local_clients.pop(item.optional_vars.id, None)

    def call(path, node, owner):
        """Capture supported HTTP operations without importing or invoking a client."""
        qualified_name = qualified(path, node.func) or ''
        name = node.func.attr if isinstance(node.func, ast.Attribute) else node.func.id if isinstance(node.func, ast.Name) else ''
        receiver = node.func.value if isinstance(node.func, ast.Attribute) else None
        base = clients.get(qualified(path, receiver)) if receiver is not None else None
        if isinstance(receiver, ast.Name) and receiver.id in local_clients:
            base = local_clients[receiver.id]
        if (qualified_name.startswith(('requests.', 'httpx.')) or base is not None) and name.lower() in ('get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'request'):
            options = {}
            for keyword in node.keywords:
                if keyword.arg:
                    options[keyword.arg] = keyword.value
                elif isinstance(keyword.value, ast.Name) and keyword.value.id in local_options:
                    options.update(local_options[keyword.value.id])
                else:
                    options.clear()
            method = (value(path, node.args[0] if node.args else options.get('method'))) if name == 'request' else name.upper()
            offset = 1 if name == 'request' else 0
            destination = node.args[offset] if len(node.args) > offset else options.get('url')
            runtime = isinstance(destination, ast.Name) and destination.id in c.input_parameters(c.variable_scope(node))
            address = None if runtime else value(path, destination)
            parameter_client = (isinstance(receiver, ast.Name) and receiver.id in local_clients
                                and receiver.id in c.input_parameters(c.variable_scope(node)))
            runtime_origin = parameter_client and not base and address and address.startswith('/')
            if base and address and address.startswith('/'):
                address = base.rstrip('/') + address
            if runtime_origin:
                address = '{runtime-origin}' + address
            request = {'from': owner()['id'], 'protocol': 'http', 'method': method or 'UNKNOWN', 'address': address or '{dynamic}', 'serviceId': files[path]['serviceId'], 'evidence': 'python-http-client', **span(path, node)}
            if runtime:
                request['runtimeDestinationEvidence'] = f'The HTTP client reads its URL from caller parameter {destination.id}.'
            elif runtime_origin:
                request['runtimeDestinationEvidence'] = f'The relative path is joined to the base URL of caller-supplied HTTP client {receiver.id}.'
            result['requests'].append(request)
            return True
        return False
    return SimpleNamespace(prepare=prepare, begin_file=begin_file, enter_function=enter_function,
                           leave_function=leave_function, assign=assign, bind_context=bind_context, unbind_context=unbind_context, call=call)
