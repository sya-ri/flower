"""Optional python-sql evidence rules over the shared Python syntax context."""
import ast
import re
from types import SimpleNamespace

def create_rule(c):
    """Build an isolated rule instance for one captured analysis pass."""
    result, files, modules, trees = (c.result, c.files, c.modules, c.trees)
    classes, bindings, functions = (c.classes, c.bindings, c.functions)
    qualified, value, symbol = (c.qualified, c.value, c.symbol)
    add_node, edge, span = (c.add_node, c.edge, c.span)
    tables = {item['id']: item for item in c.context.get('previous', {}).get('nodes', []) if item['kind'] == 'store'}

    def call(path, node, owner):
        """Extract table references only from statically recovered SQL statements."""
        name = node.func.attr if isinstance(node.func, ast.Attribute) else ''
        if name in ('execute', 'executemany', 'query') and node.args:
            sql = value(path, node.args[0])
            if sql and re.match('\\s*(SELECT|INSERT|UPDATE|DELETE)\\b', sql, re.I):
                write = bool(re.match('\\s*(INSERT|UPDATE|DELETE)\\b', sql, re.I))
                for table_name in re.findall('\\b(?:FROM|JOIN|UPDATE|INTO)\\s+["`\\[]?([\\w.]+)', sql, re.I):
                    candidates = [item for item in tables.values() if item['label'] == table_name and item['projectId'] == files[path]['projectId']]
                    resource = candidates[0] if len(candidates) == 1 else add_node(path, node, 'store', table_name, id=f"store:sql:{files[path]['serviceId']}:{table_name}", runtime='database', layer='data', properties={'storage': 'table', 'sourceRole': 'reference'})
                    edge(owner(), resource, path, node, 'write' if write else 'read', 'sql-literal-table', 'inferred')
                return True
        return False
    return SimpleNamespace(call=call)
