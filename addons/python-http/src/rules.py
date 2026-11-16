"""Optional python-http evidence rules over the shared Python syntax context."""
import ast
import re
from types import SimpleNamespace

def create_rule(c):
    """Build an isolated rule instance for one captured analysis pass."""
    result, files, modules, trees = (c.result, c.files, c.modules, c.trees)
    classes, bindings, functions = (c.classes, c.bindings, c.functions)
    qualified, value, symbol = (c.qualified, c.value, c.symbol)
    add_node, edge, span = (c.add_node, c.edge, c.span)
    clients = {}

    def prepare():
        """Recover static base addresses from supported Python HTTP client declarations."""
        for path in trees:
            for name, initializer in c.assignments[path].items():
                if isinstance(initializer, ast.Call) and qualified(path, initializer.func) in ('httpx.Client', 'httpx.AsyncClient', 'requests.Session'):
                    clients[f'{modules[path]}.{name}'] = next((value(path, item.value) for item in initializer.keywords if item.arg == 'base_url'), '') or ''

    def call(path, node, owner):
        """Capture supported HTTP operations without importing or invoking a client."""
        qualified_name = qualified(path, node.func) or ''
        name = node.func.attr if isinstance(node.func, ast.Attribute) else node.func.id if isinstance(node.func, ast.Name) else ''
        client_base = clients.get(qualified(path, node.func.value)) if isinstance(node.func, ast.Attribute) else None
        if (qualified_name.startswith(('requests.', 'httpx.')) or client_base is not None) and name.lower() in ('get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'request'):
            method = (value(path, node.args[0]) if node.args else None) if name == 'request' else name.upper()
            offset = 1 if name == 'request' else 0
            address = value(path, node.args[offset]) if len(node.args) > offset else next((value(path, keyword.value) for keyword in node.keywords if keyword.arg == 'url'), None)
            if client_base and address and address.startswith('/'):
                address = client_base.rstrip('/') + address
            result['requests'].append({'from': owner()['id'], 'protocol': 'http', 'method': method or 'UNKNOWN', 'address': address or '{dynamic}', 'serviceId': files[path]['serviceId'], 'evidence': 'python-http-client', **span(path, node)})
            return True
        return False
    return SimpleNamespace(prepare=prepare, call=call)
